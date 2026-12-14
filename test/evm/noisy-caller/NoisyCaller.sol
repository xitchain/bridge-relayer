// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Test only: emits unrelated events, then calls a contract in the same
// transaction. A caller chooses how many logs a transaction carries.
contract NoisyCaller {
    event Noise(uint256 index);

    function relay(address target, uint256 events, bytes calldata data) external {
        for (uint256 i = 0; i < events; i++) emit Noise(i);
        (bool ok,) = target.call(data);
        require(ok, "call failed");
    }
}
