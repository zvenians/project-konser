// Call only around SELECTs. Never replay a transaction, provider call, or uncertain write.
export async function retryDatabaseRead<T>(
  read: () => PromiseLike<T>,
  pause = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    if (code !== "CONNECT_TIMEOUT" && code !== "CONNECTION_CLOSED") throw error;
    await pause(200);
    return read();
  }
}
