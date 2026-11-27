import net from 'node:net'

/**
 * A TCP proxy a test can cut and restore, to simulate a REAL network partition.
 *
 * Calling `provider.disconnect()` is a polite, client-initiated goodbye. Real networks
 * fail abruptly: Wi-Fi drops, a laptop sleeps, a mobile tunnel closes. `sever()` kills
 * every open connection and refuses new ones, so the provider has to notice on its own
 * and heal through its automatic reconnect: the path real users depend on.
 *
 * (A blackholing partition that silently drops packets would only be noticed after the
 * provider's ping timeout, tens of seconds, which is too slow for a unit test.)
 */
export class FlakyProxy {
  private readonly sockets = new Set<net.Socket>()
  private severed = false

  private constructor(
    private readonly server: net.Server,
    readonly port: number,
  ) {}

  static async start(targetPort: number): Promise<FlakyProxy> {
    // eslint-disable-next-line prefer-const -- assigned after construction, referenced by the handler
    let proxy: FlakyProxy
    const server = net.createServer((client) => {
      if (proxy.severed) {
        client.destroy()
        return
      }
      const upstream = net.connect(targetPort, '127.0.0.1')
      for (const socket of [client, upstream]) {
        proxy.sockets.add(socket)
        socket.on('error', () => {
          client.destroy()
          upstream.destroy()
        })
        socket.on('close', () => {
          proxy.sockets.delete(socket)
          client.destroy()
          upstream.destroy()
        })
      }
      client.pipe(upstream)
      upstream.pipe(client)
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as net.AddressInfo
    proxy = new FlakyProxy(server, address.port)
    return proxy
  }

  /** Cut every open connection and refuse new ones. */
  sever(): void {
    this.severed = true
    for (const socket of this.sockets) socket.destroy()
  }

  /** Accept connections again. */
  restore(): void {
    this.severed = false
  }

  get isSevered(): boolean {
    return this.severed
  }

  async close(): Promise<void> {
    this.sever()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }
}
