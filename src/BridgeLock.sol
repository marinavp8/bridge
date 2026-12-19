// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {BridgeBase} from "./BridgeBase.sol";

/// @notice Red de origen del token: bloquea (lock) al salir y desbloquea (unlock) al volver.
contract BridgeLock is BridgeBase {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;

    constructor(IERC20 token_, Params memory p) BridgeBase(p) {
        token = token_;
    }

    /// @notice Bloquea `amount` (requiere approve previo) para recibir wrapped en la otra red.
    function lock(uint256 amount, address to) external whenNotPaused nonReentrant {
        _initiate(to, amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    function _release(address to, uint256 amount) internal override {
        token.safeTransfer(to, amount);
    }
}
