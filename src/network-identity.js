import { id } from "ethers";

// The network one relayer process serves. XITCOIN_BRIDGE_NETWORK selects it
// once, at start: "testnet" (also when unset) or "mainnet"; any other value
// stops the process. Every identity check reads NETWORK, so a process accepts
// configurations, RPC origins, ledgers and signatures of that network only.
// A mainnet configuration without the variable, or a testnet configuration
// with it, is refused.
//
// `routeId` is both the Xitcoin route and the Cronos vault route, the keccak256
// of the route label. The mainnet vault and the mainnet genesis must carry it.
//
// `signerPorts` are the loopback ports of signers 1 to 3. They differ between the
// networks, so that both bridges can run on the same servers and neither
// coordinator can reach the other network's signers. `submitterUser` begins the
// name of the system account of each submitter, followed by its destination: one
// network's submitters never run as, or read the keys of, the other's.
const profile = ({ mode, cronosChainId, xitcoinChainId, routeLabel, signerPorts, submitterUser }) => Object.freeze({ mode, cronosChainId,
  cronosChainIdText: String(cronosChainId), cronosChainIdBig: BigInt(cronosChainId), xitcoinChainId, routeLabel, routeId: id(routeLabel),
  signerPorts: Object.freeze(signerPorts), submitterUser });

export const NETWORKS = Object.freeze({
  testnet: profile({ mode: "testnet", cronosChainId: 338, xitcoinChainId: "xitcoin-testnet-pq-1",
    routeLabel: "XTC:CRONOS-TESTNET:338:XITCOIN-TESTNET-PQ-1", signerPorts: [43_101, 43_102, 43_103],
    submitterUser: "xitcoin-bridge-submitter-" }),
  mainnet: profile({ mode: "mainnet", cronosChainId: 25, xitcoinChainId: "xitcoin", routeLabel: "XTC:CRONOS:25:XITCOIN",
    signerPorts: [44_101, 44_102, 44_103], submitterUser: "xitchain-relais-" }),
});

export function selectNetwork(name) {
  const key = name === undefined ? "testnet" : name;
  if (typeof key !== "string" || !Object.hasOwn(NETWORKS, key)) throw new Error("XITCOIN_BRIDGE_NETWORK must be testnet or mainnet");
  return NETWORKS[key];
}

export const NETWORK = selectNetwork(process.env.XITCOIN_BRIDGE_NETWORK);
