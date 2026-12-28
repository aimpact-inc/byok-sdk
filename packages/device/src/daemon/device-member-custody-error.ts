/** A member custody entry or state record that cannot be used. The message names the entry, never its content. */
export class DeviceMemberCustodyError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DeviceMemberCustodyError';
  }
}
