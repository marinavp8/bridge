// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {TestToken} from "../src/TestToken.sol";
import {WrappedToken} from "../src/WrappedToken.sol";
import {BridgeLock} from "../src/BridgeLock.sol";
import {BridgeMint} from "../src/BridgeMint.sol";
import {BridgeBase} from "../src/BridgeBase.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

contract BridgeTest is Test {
    TestToken tka;
    WrappedToken wtka;
    BridgeLock lockB;
    BridgeMint mintB;

    address admin = makeAddr("admin");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address v1 = makeAddr("v1");
    address v2 = makeAddr("v2");
    address v3 = makeAddr("v3");

    uint256 constant E = 1e18;

    function setUp() public {
        address[] memory vs = new address[](3);
        vs[0] = v1;
        vs[1] = v2;
        vs[2] = v3;
        tka = new TestToken();
        wtka = new WrappedToken("Wrapped TKA", "wTKA");
        // pool de 3 y comité de 3: aquí el comité son todos (la aleatoriedad se prueba en CommitteeTest)
        lockB = new BridgeLock(tka, _params(2, admin, vs, 2, 3, 30 days));
        mintB = new BridgeMint(wtka, _params(1, admin, vs, 2, 3, 30 days));
        wtka.setBridge(address(mintB));
        tka.mint(alice, 10_000 * E);
        vm.prank(alice);
        tka.approve(address(lockB), type(uint256).max);
    }

    function _params(uint256 peer, address adm, address[] memory vs, uint256 th, uint256 size, uint256 epochLen)
        internal
        pure
        returns (BridgeBase.Params memory)
    {
        return BridgeBase.Params(peer, adm, vs, th, size, epochLen, 1 * E, 1000 * E, 5000 * E);
    }

    function _relay(BridgeBase dst, uint256 n, address to, uint256 amt) internal {
        vm.prank(v1);
        dst.confirm(n, to, amt);
        vm.prank(v2);
        dst.confirm(n, to, amt);
    }

    function test_roundTrip() public {
        vm.prank(alice);
        lockB.lock(100 * E, bob);
        assertEq(tka.balanceOf(address(lockB)), 100 * E);
        _relay(mintB, 0, bob, 100 * E);
        assertEq(wtka.balanceOf(bob), 100 * E);

        vm.prank(bob);
        mintB.burn(40 * E, alice);
        assertEq(wtka.balanceOf(bob), 60 * E);
        assertEq(wtka.totalSupply(), 60 * E);
        _relay(lockB, 0, alice, 40 * E);
        assertEq(tka.balanceOf(address(lockB)), 60 * E);
        assertEq(tka.balanceOf(alice), 10_000 * E - 60 * E);
    }

    function test_belowThresholdDoesNotExecute() public {
        vm.prank(alice);
        lockB.lock(10 * E, bob);
        vm.prank(v1);
        mintB.confirm(0, bob, 10 * E);
        assertEq(wtka.balanceOf(bob), 0);
        (uint256 c, bool ex) = mintB.status(mintB.transferId(0, bob, 10 * E));
        assertEq(c, 1);
        assertFalse(ex);
    }

    function test_onlyValidator_noDoubleConfirm_noReplay() public {
        vm.prank(alice);
        vm.expectRevert(BridgeBase.NotValidator.selector);
        mintB.confirm(0, bob, E);

        vm.startPrank(v1);
        mintB.confirm(0, bob, E);
        vm.expectRevert(BridgeBase.AlreadyConfirmed.selector);
        mintB.confirm(0, bob, E);
        vm.stopPrank();

        vm.prank(v2);
        mintB.confirm(0, bob, E); // ejecuta
        vm.prank(v3);
        vm.expectRevert(BridgeBase.AlreadyExecuted.selector);
        mintB.confirm(0, bob, E);
    }

    function test_differentParamsAreDifferentProposals() public {
        vm.prank(v1);
        mintB.confirm(0, bob, 10 * E);
        vm.prank(v2);
        mintB.confirm(0, bob, 20 * E); // distinta cantidad: no suma
        assertEq(wtka.balanceOf(bob), 0);
    }

    function test_limits() public {
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.BelowMin.selector, E / 2, E));
        lockB.lock(E / 2, bob);
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.AboveMaxPerTx.selector, 1001 * E, 1000 * E));
        lockB.lock(1001 * E, bob);
        vm.expectRevert(BridgeBase.InvalidAddress.selector);
        lockB.lock(E, address(0));
        for (uint256 i; i < 5; i++) {
            lockB.lock(1000 * E, bob);
        }
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.DailyLimitExceeded.selector, E, 0));
        lockB.lock(E, bob);
        assertEq(lockB.remainingOut(), 0);
        vm.warp(block.timestamp + 1 days);
        assertEq(lockB.remainingOut(), 5000 * E);
        lockB.lock(E, bob);
        vm.stopPrank();
    }

    function test_incomingLimitAlsoApplies() public {
        vm.prank(admin);
        mintB.setLimits(E, 100 * E, 150 * E);
        _relay(mintB, 0, bob, 100 * E);
        vm.prank(v1);
        mintB.confirm(1, bob, 100 * E);
        vm.prank(v2);
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.DailyLimitExceeded.selector, 100 * E, 50 * E));
        mintB.confirm(1, bob, 100 * E);
        vm.warp(block.timestamp + 1 days);
        vm.prank(v2);
        mintB.confirm(1, bob, 100 * E);
        assertEq(wtka.balanceOf(bob), 200 * E);
    }

    function test_pause() public {
        vm.prank(alice);
        vm.expectRevert(); // sin rol
        lockB.pause();

        vm.prank(admin);
        lockB.pause();
        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        lockB.lock(E, bob);
        vm.prank(v1);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        lockB.confirm(0, bob, E);

        vm.prank(admin);
        lockB.unpause();
        vm.prank(alice);
        lockB.lock(E, bob);
    }

    function test_adminConfig() public {
        vm.prank(alice);
        vm.expectRevert();
        lockB.setLimits(E, 2 * E, 3 * E);

        vm.startPrank(admin);
        vm.expectRevert(BridgeBase.InvalidLimits.selector);
        lockB.setLimits(5 * E, 2 * E, 3 * E);
        lockB.setLimits(2 * E, 20 * E, 30 * E);
        assertEq(lockB.minAmount(), 2 * E);
        assertEq(lockB.maxAmountPerTx(), 20 * E);
        assertEq(lockB.dailyLimit(), 30 * E);

        address v4 = makeAddr("v4");
        lockB.addValidator(v4);
        assertTrue(lockB.isValidator(v4));
        vm.expectRevert(BridgeBase.InvalidThreshold.selector);
        lockB.setThreshold(4); // umbral > comité (3)
        lockB.setCommittee(4, 30 days);
        lockB.setThreshold(4);
        vm.expectRevert(BridgeBase.InvalidCommittee.selector);
        lockB.removeValidator(v4); // el pool quedaría por debajo del comité
        lockB.setThreshold(2);
        lockB.setCommittee(3, 30 days);
        lockB.removeValidator(v4);
        assertEq(lockB.validators().length, 3);
        vm.expectRevert(BridgeBase.InvalidThreshold.selector);
        lockB.setThreshold(5);
        vm.stopPrank();
    }

    function test_wrappedOnlyBridge() public {
        vm.expectRevert(WrappedToken.NotBridge.selector);
        wtka.bridgeMint(alice, E);
        vm.expectRevert(WrappedToken.BridgeAlreadySet.selector);
        wtka.setBridge(alice);
    }
}

/// Comité aleatorio: pool de 7 validadores, 3 elegidos por época, umbral 2.
contract CommitteeTest is Test {
    TestToken tka;
    WrappedToken wtka;
    BridgeMint mintB;
    address admin = makeAddr("admin");
    address bob = makeAddr("bob");
    address[] pool;
    uint256 constant E = 1e18;

    function setUp() public {
        for (uint256 i; i < 7; i++) {
            pool.push(makeAddr(string.concat("val", vm.toString(i))));
        }
        wtka = new WrappedToken("Wrapped TKA", "wTKA");
        mintB = new BridgeMint(
            wtka, BridgeBase.Params(1, admin, pool, 2, 3, 60, 1 * E, 1000 * E, 5000 * E)
        );
        wtka.setBridge(address(mintB));
    }

    function _notMember() internal view returns (address) {
        for (uint256 i; i < pool.length; i++) {
            if (!mintB.isCommitteeMember(pool[i])) return pool[i];
        }
        revert("todos son miembros");
    }

    function test_committeeHas3DistinctMembersFromPool() public view {
        address[] memory c = mintB.committeeMembers();
        assertEq(c.length, 3);
        assertTrue(c[0] != c[1] && c[1] != c[2] && c[0] != c[2]);
        for (uint256 i; i < 3; i++) {
            assertTrue(mintB.isValidator(c[i]));
            assertTrue(mintB.isCommitteeMember(c[i]));
        }
    }

    function test_onlyCommitteeCanConfirm() public {
        address out = _notMember();
        vm.prank(out);
        vm.expectRevert(BridgeBase.NotInCommittee.selector);
        mintB.confirm(0, bob, 10 * E);

        address[] memory c = mintB.committeeMembers();
        vm.prank(c[0]);
        mintB.confirm(0, bob, 10 * E);
        vm.prank(c[1]);
        mintB.confirm(0, bob, 10 * E);
        assertEq(wtka.balanceOf(bob), 10 * E);
    }

    function test_cannotRotateEarly_andExpiredCommitteeBlocks() public {
        vm.expectRevert(BridgeBase.EpochNotElapsed.selector);
        mintB.rotate();

        address[] memory c = mintB.committeeMembers();
        vm.warp(block.timestamp + 61);
        assertTrue(mintB.committeeExpired());
        vm.prank(c[0]);
        vm.expectRevert(BridgeBase.CommitteeExpired.selector);
        mintB.confirm(0, bob, 10 * E);
        assertFalse(mintB.isCommitteeMember(c[0]));

        mintB.rotate(); // lo puede llamar cualquiera
        assertEq(mintB.currentEpoch(), 2);
        assertFalse(mintB.committeeExpired());
    }

    function test_confirmationsDoNotMixAcrossEpochs() public {
        address[] memory c1 = mintB.committeeMembers();
        vm.prank(c1[0]);
        mintB.confirm(0, bob, 10 * E);

        vm.warp(block.timestamp + 61);
        vm.roll(block.number + 1);
        mintB.rotate();
        address[] memory c2 = mintB.committeeMembers();
        bytes32 id = mintB.transferId(0, bob, 10 * E);
        (uint256 n,) = mintB.status(id);
        assertEq(n, 0); // la confirmación del comité anterior ya no cuenta

        vm.prank(c2[0]);
        mintB.confirm(0, bob, 10 * E);
        assertEq(wtka.balanceOf(bob), 0); // 1 de 2 en el comité nuevo
        vm.prank(c2[1]);
        mintB.confirm(0, bob, 10 * E);
        assertEq(wtka.balanceOf(bob), 10 * E);
    }

    function test_rotationEventuallyPicksEveryone() public {
        bool[7] memory seen;
        for (uint256 e; e < 60; e++) {
            address[] memory c = mintB.committeeMembers();
            for (uint256 i; i < 3; i++) {
                for (uint256 j; j < 7; j++) {
                    if (pool[j] == c[i]) seen[j] = true;
                }
            }
            vm.warp(block.timestamp + 61);
            vm.roll(block.number + 1);
            vm.prevrandao(bytes32(uint256(keccak256(abi.encode(e)))));
            mintB.rotate();
        }
        for (uint256 j; j < 7; j++) {
            assertTrue(seen[j], "un validador nunca fue elegido");
        }
    }

    function test_adminCommitteeConfig() public {
        vm.startPrank(admin);
        vm.expectRevert(BridgeBase.InvalidCommittee.selector);
        mintB.setCommittee(8, 60); // más que el pool
        vm.expectRevert(BridgeBase.InvalidCommittee.selector);
        mintB.setCommittee(3, 5); // época demasiado corta
        vm.expectRevert(BridgeBase.InvalidThreshold.selector);
        mintB.setCommittee(1, 60); // umbral 2 > comité 1
        mintB.setCommittee(5, 120);
        mintB.setThreshold(3);
        mintB.removeValidator(pool[0]);
        mintB.removeValidator(pool[1]); // pool = 5 = comité
        vm.expectRevert(BridgeBase.InvalidCommittee.selector);
        mintB.removeValidator(pool[2]); // dejaría el pool (4) por debajo del comité (5)
        vm.stopPrank();
    }
}
