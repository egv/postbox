---
key: conventions
mode: append
---

- Use strict TypeScript. Narrow `unknown` at input boundaries and avoid `any`.
- Use contract-first HTTP and MCP development. Both transports delegate to the same operation and return the same result.
- Check repository inputs with `lstat` and read files using `O_NOFOLLOW`. Verify canonical containment, file type, and applicable size limits before accepting content.
