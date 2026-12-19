// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Token de demo de la red A con faucet abierto (solo para pruebas locales).
contract TestToken is ERC20 {
    constructor() ERC20("Token A", "TKA") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
