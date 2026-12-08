// Compatibility for older callers. Managed sync never reads or sends local
// configuration, even when a database or environment still opts into it.
export async function syncToCloud(
  _machineId: string,
  _createdKey: string | null = null,
  _options: { explicitEnable?: boolean } = {}
): Promise<{ error: string }> {
  return { error: "Managed Cloud Sync has been retired." };
}
