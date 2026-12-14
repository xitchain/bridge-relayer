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
const profile = ({ mode, cronosChainId, xitcoinChainId, routeLabel }) => Object.freeze({ mode, cronosChainId,
  cronosChainIdText: String(cronosChainId), cronosChainIdBig: BigInt(cronosChainId), xitcoinChainId, routeLabel, routeId: id(routeLabel) });

export const NETWORKS = Object.freeze({
  testnet: profile({ mode: "testnet", cronosChainId: 338, xitcoinChainId: "xitcoin-testnet-pq-1",
    routeLabel: "XTC:CRONOS-TESTNET:338:XITCOIN-TESTNET-PQ-1" }),
  mainnet: profile({ mode: "mainnet", cronosChainId: 25, xitcoinChainId: "xitcoin", routeLabel: "XTC:CRONOS:25:XITCOIN" }),
});

export function selectNetwork(name) {
  const key = name === undefined ? "testnet" : name;
  if (typeof key !== "string" || !Object.hasOwn(NETWORKS, key)) throw new Error("XITCOIN_BRIDGE_NETWORK must be testnet or mainnet");
  return NETWORKS[key];
}

export const NETWORK = selectNetwork(process.env.XITCOIN_BRIDGE_NETWORK);
