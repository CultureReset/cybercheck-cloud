"""Small Python client for the NEXT GENT authenticated platform API."""
import json
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Client:
    def __init__(self, base_url, token, workspace_id):
        parsed = urlsplit(base_url)
        loopback = parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1")
        if not (parsed.scheme == "https" or loopback) or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError("Use HTTPS or a loopback platform URL")
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.workspace_id = workspace_id
        self.opener = build_opener(NoRedirect())

    def request(self, path, method="GET", body=None):
        if not path.startswith("/") or path.startswith("//"):
            raise ValueError("A platform-relative path is required")
        data = None if body is None else json.dumps(body).encode()
        request = Request(self.base_url + path, data=data, method=method, headers={
            "Authorization": "Bearer " + self.token,
            "Content-Type": "application/json",
        })
        try:
            with self.opener.open(request, timeout=30) as response:
                return json.load(response)
        except HTTPError as error:
            raise RuntimeError("NEXT GENT request failed with HTTP " + str(error.code)) from None

    def tasks(self):
        return self.request("/v1/workspaces/" + self.workspace_id + "/tasks")["tasks"]

    def submit(self, kind, task_input, idempotency_key, run_at=None):
        body = {"kind": kind, "input": task_input, "idempotencyKey": idempotency_key}
        if run_at is not None:
            body["runAt"] = run_at
        return self.request("/v1/workspaces/" + self.workspace_id + "/tasks", "POST", body)["task"]

    def notifications(self):
        return self.request("/v1/workspaces/" + self.workspace_id + "/notifications")["notifications"]

    # -- workspace API coverage added with the extension lifecycle work ----------

    def _ws(self, path=""):
        return "/v1/workspaces/" + self.workspace_id + path

    def get_task(self, task_id):
        return self.request(self._ws("/tasks/" + task_id))

    def approve_task(self, task_id, input_hash):
        return self.request(self._ws("/tasks/" + task_id + "/approve"), "POST", {"inputHash": input_hash})

    def cancel_task(self, task_id):
        return self.request(self._ws("/tasks/" + task_id + "/cancel"), "POST", {})

    def reconcile_task(self, task_id, external_id=None, confirmed_no_remote_job=False):
        body = {"confirmedNoRemoteJob": confirmed_no_remote_job}
        if external_id is not None:
            body["externalId"] = external_id
        return self.request(self._ws("/tasks/" + task_id + "/reconcile"), "POST", body)

    def files(self):
        return self.request(self._ws("/files"))["files"]

    def put_file(self, name, content):
        import base64
        return self.request(self._ws("/files"), "POST", {
            "name": name, "base64": base64.b64encode(content).decode("ascii")})["file"]

    def models(self):
        return self.request(self._ws("/models"))["models"]

    def complete(self, model_id, prompt, max_tokens=None):
        body = {"prompt": prompt}
        if max_tokens is not None:
            body["maxTokens"] = max_tokens
        return self.request(self._ws("/models/" + model_id + "/complete"), "POST", body)

    def usage(self):
        return self.request(self._ws("/usage"))

    def runtimes(self):
        return self.request(self._ws("/runtimes"))["runtimes"]

    def probe_runtime(self, runtime_id):
        return self.request(self._ws("/runtimes/" + runtime_id + "/probe"))

    def read_connector(self, connector_id, capability, arguments=None):
        return self.request(self._ws("/connectors/" + connector_id + "/read"), "POST",
                            {"capability": capability, "arguments": arguments or {}})
