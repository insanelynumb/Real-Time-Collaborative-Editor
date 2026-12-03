import { z } from 'zod'

// Zod normally compiles validators with `new Function(...)` for speed. Our Content-Security-Policy
// forbids eval (it is what stops injected scripts running), so the browser blocks it and reports a
// violation each time zod probes for it. The API replies are tiny, so compilation buys nothing:
// turn it off and keep the policy strict.
//
// This MUST run before any schema is created, because zod probes while a schema is being built.
// ES module imports are hoisted, so a `z.config()` call in main.tsx would run too late. Instead,
// every module that defines schemas imports `z` from HERE, which guarantees this line ran first.
z.config({ jitless: true })

export { z }
