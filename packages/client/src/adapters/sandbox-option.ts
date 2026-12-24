/** The end of a refusal, for a Host that asks for what only the user of the device may give. */
export function sandboxHint(value: unknown): string {
  return value === 'danger-full-access' ? '; only the user of this device turns the sandbox off, with DaemonConfig.runWithoutAsking' : '';
}
