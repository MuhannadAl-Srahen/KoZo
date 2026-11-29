// Every /auth/* request: sign-in through Steam (src/api.js).
import { handle } from '../../src/api.js'
export const onRequest = (ctx) => handle(ctx.request, ctx.env)
