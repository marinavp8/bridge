// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Token wrapped de la red B: solo el puente puede acuñar y quemar.
contract WrappedToken is ERC20 {
    address public immutable deployer;
    address public bridge;

    error NotBridge();
    error BridgeAlreadySet();
    error NotDeployer();

    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {
        deployer = msg.sender;
    }

    /// @notice Fija el puente una sola vez (el puente necesita la dirección del token al desplegarse).
    function setBridge(address bridge_) external {
        if (msg.sender != deployer) revert NotDeployer();
        if (bridge != address(0)) revert BridgeAlreadySet();
        bridge = bridge_;
    }

    function bridgeMint(address to, uint256 amount) external {
        if (msg.sender != bridge) revert NotBridge();
        _mint(to, amount);
    }

    function bridgeBurn(address from, uint256 amount) external {
        if (msg.sender != bridge) revert NotBridge();
        _burn(from, amount);
    }
}
