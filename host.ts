// Host artifact shipped by bb to connected machines (including Uno cloud VMs).
// Re-exports bb's generic ACP provider bridge so Antigravity (`agy acp`) runs
// natively on the Uno VM where the user's Google/Antigravity subscription lives.

export { experimental_acpProviderBridge as experimental_providerBridge } from "@get-bb/plugin-sdk/provider-bridge/acp";
