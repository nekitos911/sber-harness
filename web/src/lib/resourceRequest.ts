// Allow the server's 10 s collector timeout and up to 1 s for admission to settle.
export async function readResourceSample<T>(request: AbortController, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = setTimeout(() => request.abort(), 12_000)
  try {
    const sample = await read(request.signal)
    request.signal.throwIfAborted()
    return sample
  } finally {
    clearTimeout(deadline)
  }
}
