// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";

/// @notice Lógica común del puente: pausa, límites configurables y validadores externos (M de N).
/// Saliente: el usuario inicia la transferencia (lock o burn) y se emite `Initiated`.
/// Entrante: cada validador llama a `confirm`; al llegar al umbral se ejecuta (unlock o mint).
abstract contract BridgeBase is AccessControl, Pausable, ReentrancyGuard {
    using EnumerableSet for EnumerableSet.AddressSet;

    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    uint256 public constant WINDOW = 1 days;

    struct Window {
        uint256 start;
        uint256 used;
    }

    struct Proposal {
        uint256 confirmations; // confirmaciones de la época `epoch`
        bool executed;
        uint256 epoch; // época del comité a la que pertenecen las confirmaciones
    }

    struct Params {
        uint256 peerChainId;
        address admin;
        address[] validators; // pool de validadores registrados
        uint256 threshold; // confirmaciones necesarias dentro del comité
        uint256 committeeSize; // miembros elegidos al azar en cada época
        uint256 epochLength; // segundos de vigencia de un comité
        uint256 minAmount;
        uint256 maxAmountPerTx;
        uint256 dailyLimit;
    }

    /// chainId de la otra red
    uint256 public immutable peerChainId;

    // ---- límites (en unidades mínimas del token) ----
    uint256 public minAmount;
    uint256 public maxAmountPerTx;
    uint256 public dailyLimit;
    Window public outWindow; // volumen saliente en la ventana de 24h
    Window public inWindow; // volumen entrante en la ventana de 24h

    // ---- transferencias salientes ----
    uint256 public nonce;

    // ---- validadores ----
    EnumerableSet.AddressSet private _validators;
    uint256 public threshold;
    mapping(bytes32 => Proposal) public proposals;
    mapping(bytes32 => mapping(uint256 => mapping(address => bool))) private _confirmed; // id => época => validador

    // ---- comité aleatorio por época ----
    uint256 public committeeSize;
    uint256 public epochLength;
    uint256 public currentEpoch;
    uint256 public committeeStart;
    address[] private _committee;
    mapping(uint256 => mapping(address => bool)) private _inCommittee; // época => miembro

    event Initiated(uint256 indexed nonce, address indexed from, address indexed to, uint256 amount);
    event Confirmed(bytes32 indexed id, uint256 indexed nonce, address indexed validator, uint256 confirmations);
    event Executed(bytes32 indexed id, uint256 indexed nonce, address indexed to, uint256 amount);
    event LimitsUpdated(uint256 minAmount, uint256 maxAmountPerTx, uint256 dailyLimit);
    event ValidatorAdded(address indexed validator);
    event ValidatorRemoved(address indexed validator);
    event ThresholdUpdated(uint256 threshold);
    event CommitteeRotated(uint256 indexed epoch, address[] members);
    event CommitteeConfigUpdated(uint256 committeeSize, uint256 epochLength);

    error InvalidAddress();
    error InvalidAmount();
    error BelowMin(uint256 amount, uint256 min);
    error AboveMaxPerTx(uint256 amount, uint256 max);
    error DailyLimitExceeded(uint256 amount, uint256 remaining);
    error InvalidLimits();
    error NotValidator();
    error AlreadyConfirmed();
    error AlreadyExecuted();
    error InvalidThreshold();
    error ValidatorExists();
    error ValidatorUnknown();
    error NotInCommittee();
    error CommitteeExpired();
    error EpochNotElapsed();
    error InvalidCommittee();

    constructor(Params memory p) {
        if (p.admin == address(0)) revert InvalidAddress();
        peerChainId = p.peerChainId;
        _grantRole(DEFAULT_ADMIN_ROLE, p.admin);
        _grantRole(PAUSER_ROLE, p.admin);
        for (uint256 i; i < p.validators.length; i++) {
            if (p.validators[i] == address(0)) revert InvalidAddress();
            if (!_validators.add(p.validators[i])) revert ValidatorExists();
            emit ValidatorAdded(p.validators[i]);
        }
        _setCommitteeConfig(p.committeeSize, p.epochLength);
        if (p.threshold == 0 || p.threshold > p.committeeSize) revert InvalidThreshold();
        threshold = p.threshold;
        emit ThresholdUpdated(p.threshold);
        _setLimits(p.minAmount, p.maxAmountPerTx, p.dailyLimit);
        _rotate();
    }

    // ------------------------------------------------------------ admin

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    function setLimits(uint256 minAmount_, uint256 maxAmountPerTx_, uint256 dailyLimit_)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        _setLimits(minAmount_, maxAmountPerTx_, dailyLimit_);
    }

    function addValidator(address v) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (v == address(0)) revert InvalidAddress();
        if (!_validators.add(v)) revert ValidatorExists();
        emit ValidatorAdded(v);
    }

    function removeValidator(address v) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (!_validators.remove(v)) revert ValidatorUnknown();
        if (_validators.length() < committeeSize) revert InvalidCommittee();
        emit ValidatorRemoved(v);
    }

    function setThreshold(uint256 t) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (t == 0 || t > committeeSize) revert InvalidThreshold();
        threshold = t;
        emit ThresholdUpdated(t);
    }

    /// @notice Tamaño del comité y duración de la época. Se aplica a partir de la siguiente rotación.
    function setCommittee(uint256 size, uint256 epochLength_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setCommitteeConfig(size, epochLength_);
        if (threshold > size) revert InvalidThreshold();
    }

    function _setCommitteeConfig(uint256 size, uint256 epochLength_) internal {
        if (size == 0 || size > _validators.length() || epochLength_ < 10) revert InvalidCommittee();
        committeeSize = size;
        epochLength = epochLength_;
        emit CommitteeConfigUpdated(size, epochLength_);
    }

    function _setLimits(uint256 min_, uint256 maxTx_, uint256 daily_) internal {
        if (min_ == 0 || min_ > maxTx_ || maxTx_ > daily_) revert InvalidLimits();
        minAmount = min_;
        maxAmountPerTx = maxTx_;
        dailyLimit = daily_;
        emit LimitsUpdated(min_, maxTx_, daily_);
    }

    // ------------------------------------------------------------ saliente

    function _initiate(address to, uint256 amount) internal {
        if (to == address(0)) revert InvalidAddress();
        if (amount < minAmount) revert BelowMin(amount, minAmount);
        if (amount > maxAmountPerTx) revert AboveMaxPerTx(amount, maxAmountPerTx);
        _consume(outWindow, amount);
        emit Initiated(nonce++, msg.sender, to, amount);
    }

    // ------------------------------------------------------------ entrante

    /// @notice id de una transferencia entrante (red origen = peerChainId).
    function transferId(uint256 srcNonce, address to, uint256 amount) public view returns (bytes32) {
        return keccak256(abi.encode(peerChainId, srcNonce, to, amount));
    }

    /// @notice Un validador confirma una transferencia ocurrida en la otra red.
    /// La confirmación que alcanza el umbral ejecuta la entrega (unlock o mint).
    /// Si la entrega supera el límite, la última confirmación revierte y se reintenta más tarde.
    function confirm(uint256 srcNonce, address to, uint256 amount) external whenNotPaused nonReentrant {
        if (!_validators.contains(msg.sender)) revert NotValidator();
        if (_expired()) revert CommitteeExpired();
        uint256 epoch = currentEpoch;
        if (!_inCommittee[epoch][msg.sender]) revert NotInCommittee();

        bytes32 id = transferId(srcNonce, to, amount);
        Proposal storage p = proposals[id];
        if (p.executed) revert AlreadyExecuted();
        if (p.epoch != epoch) {
            // Un comité nuevo empieza de cero: no se suman confirmaciones de comités distintos
            p.epoch = epoch;
            p.confirmations = 0;
        }
        if (_confirmed[id][epoch][msg.sender]) revert AlreadyConfirmed();
        _confirmed[id][epoch][msg.sender] = true;
        p.confirmations++;
        emit Confirmed(id, srcNonce, msg.sender, p.confirmations);

        if (p.confirmations >= threshold) {
            p.executed = true;
            if (amount > maxAmountPerTx) revert AboveMaxPerTx(amount, maxAmountPerTx);
            _consume(inWindow, amount);
            _release(to, amount);
            emit Executed(id, srcNonce, to, amount);
        }
    }

    // ------------------------------------------------------------ comité

    /// @notice Elige un comité nuevo cuando el actual ha caducado. Puede llamarlo cualquiera.
    /// Demo: la semilla usa prevrandao + blockhash, que un productor de bloques puede sesgar;
    /// en producción haría falta un beacon (VRF, drand, commit-reveal).
    function rotate() external {
        if (!_expired()) revert EpochNotElapsed();
        _rotate();
    }

    function _rotate() internal {
        address[] memory pool = _validators.values();
        uint256 n = pool.length;
        uint256 k = committeeSize;
        uint256 epoch = ++currentEpoch;
        uint256 seed = uint256(keccak256(abi.encode(block.prevrandao, blockhash(block.number - 1), epoch, address(this))));
        delete _committee;
        // Fisher-Yates parcial: k elementos distintos del pool
        for (uint256 i; i < k; i++) {
            uint256 j = i + (uint256(keccak256(abi.encode(seed, i))) % (n - i));
            (pool[i], pool[j]) = (pool[j], pool[i]);
            _committee.push(pool[i]);
            _inCommittee[epoch][pool[i]] = true;
        }
        committeeStart = block.timestamp;
        emit CommitteeRotated(epoch, _committee);
    }

    function _expired() internal view returns (bool) {
        return block.timestamp >= committeeStart + epochLength;
    }

    function committeeExpired() external view returns (bool) {
        return _expired();
    }

    function committeeEndsAt() external view returns (uint256) {
        return committeeStart + epochLength;
    }

    function committeeMembers() external view returns (address[] memory) {
        return _committee;
    }

    /// @notice true si `a` puede confirmar ahora (está en el comité vigente y no ha caducado).
    function isCommitteeMember(address a) external view returns (bool) {
        return !_expired() && _inCommittee[currentEpoch][a];
    }

    /// @notice ¿ha confirmado `v` esta transferencia en la época actual?
    function hasConfirmed(bytes32 id, address v) external view returns (bool) {
        return _confirmed[id][currentEpoch][v];
    }

    /// @notice Confirmaciones válidas en la época actual (las de comités anteriores no cuentan).
    function status(bytes32 id) external view returns (uint256 confirmations, bool executed) {
        Proposal storage p = proposals[id];
        return (p.executed || p.epoch == currentEpoch ? p.confirmations : 0, p.executed);
    }

    function _release(address to, uint256 amount) internal virtual;

    // ------------------------------------------------------------ límite diario

    function _consume(Window storage w, uint256 amount) internal {
        if (amount == 0) revert InvalidAmount();
        if (block.timestamp >= w.start + WINDOW) {
            w.start = block.timestamp;
            w.used = 0;
        }
        uint256 remaining = dailyLimit > w.used ? dailyLimit - w.used : 0;
        if (amount > remaining) revert DailyLimitExceeded(amount, remaining);
        w.used += amount;
    }

    function _remaining(Window storage w) internal view returns (uint256) {
        if (block.timestamp >= w.start + WINDOW) return dailyLimit;
        return dailyLimit > w.used ? dailyLimit - w.used : 0;
    }

    function remainingOut() external view returns (uint256) {
        return _remaining(outWindow);
    }

    function remainingIn() external view returns (uint256) {
        return _remaining(inWindow);
    }

    // ------------------------------------------------------------ vistas

    function validators() external view returns (address[] memory) {
        return _validators.values();
    }

    function isValidator(address v) external view returns (bool) {
        return _validators.contains(v);
    }
}
