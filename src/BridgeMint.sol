// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BridgeBase} from "./BridgeBase.sol";
import {WrappedToken} from "./WrappedToken.sol";

/// @notice Red de destino: acuña (mint) el wrapped al entrar y lo quema (burn) al volver.
contract BridgeMint is BridgeBase {
    WrappedToken public immutable token;

    constructor(WrappedToken token_, Params memory p) BridgeBase(p) {
        token = token_;
    }

    /// @notice Quema `amount` del llamante para desbloquear en la red de origen. No requiere approve.
    function burn(uint256 amount, address to) external whenNotPaused nonReentrant {
        _initiate(to, amount);
        token.bridgeBurn(msg.sender, amount);
    }

    function _release(address to, uint256 amount) internal override {
        token.bridgeMint(to, amount);
    }
}
