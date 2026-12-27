/** Start a best-effort network announcement once. A transport failure is reported
 * without crashing the local canonical transition or retrying/re-signing a vote.
 * Use only where the caller already intentionally does not await remote delivery.
 * Required request/response and awaited transaction submissions stay untouched. */
export function publishPeerAnnouncement(send: () => unknown, onError: (error: unknown) => void): void {
  const report = (error: unknown) => { try { onError(error) } catch { /* diagnostics cannot change local state */ } }
  try { void Promise.resolve(send()).catch(report) } catch (error) { report(error) }
}
