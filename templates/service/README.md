# __NAME__

A headless service app for the CyberCheck platform. `server.js` answers one
capability (`__NAMESPACE__.echo`) and handles one event (`__NAMESPACE__.ping`).

```bash
npm install && npm start                # the service, on 127.0.0.1:4310
cc publish --url http://127.0.0.1:4310  # or the address the platform can reach
```

Release signing: `cc keygen ./keys`, give the `.pub.pem` file to the platform
operator, then `cc publish --url ... --sign-key ./keys/release-<id>.key`.
Never commit the `.key` file.
