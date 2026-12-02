# __NAME__

A public form plus a private inbox for the CyberCheck platform. The `form`
surface is public and may only append to `submissions` (`"public": "append"`);
the `inbox` surface is for the workspace and can read and update them.

```bash
cc dev
```

Submissions are strangers' input: the inbox renders them with `textContent`,
never as HTML. Keep it that way.
