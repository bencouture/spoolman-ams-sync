// Injected only in the smoke container. No outbound traffic.
globalThis.fetch = async (url, options) => {
  if (url.endsWith('/login')) return Response.json({ accessToken: 'smoke-access', expiresIn: 3600 })
  if (options.headers.Authorization !== 'Bearer smoke-access') return new Response(null, { status: 401 })
  if (url.endsWith('/bind')) return Response.json({ devices: [] })
  if (url.endsWith('/preference')) {
    console.log('smoke-discovered')
    return Response.json({ uid: 52 })
  }
  throw Error('unexpected request')
}
