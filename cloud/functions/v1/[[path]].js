// Every /v1/* request: KoZo's phone API (src/api.js).
import { handle } from '../../src/api.js'
export const onRequest = (ctx) => handle(ctx.request, ctx.env)
