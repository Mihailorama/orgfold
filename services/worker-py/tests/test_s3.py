import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import uuid4

from worker.s3 import S3


async def test_s3_signs_and_sends_requests_under_the_endpoint_path() -> None:
    requests: list[tuple[str, str, str, bytes]] = []

    class Handler(BaseHTTPRequestHandler):
        def _accept(self, status: int) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            requests.append(
                (self.command, self.path, self.headers["Authorization"], self.rfile.read(length))
            )
            self.send_response(status)
            self.end_headers()

        def do_HEAD(self) -> None:
            self._accept(200)

        def do_PUT(self) -> None:
            self._accept(200)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        s3 = S3(
            endpoint=f"http://127.0.0.1:{server.server_port}/storage/v1/s3",
            region="us-east-1",
            access_key="fixture",
            secret_key=uuid4().hex,
            bucket="attachments",
        )
        try:
            await s3.ensure_bucket()
            await s3.put("example/hello world", b"hello")
        finally:
            await s3.close()
            server.shutdown()
            thread.join()
    assert [(method, path, body) for method, path, _, body in requests] == [
        ("HEAD", "/storage/v1/s3/attachments", b""),
        ("PUT", "/storage/v1/s3/attachments/example/hello%20world", b"hello"),
    ]
    assert all(
        auth.startswith("AWS4-HMAC-SHA256 Credential=fixture/") for _, _, auth, _ in requests
    )


async def test_s3_round_trips_a_multipart_object(s3: S3) -> None:
    key = f"selfcheck/{uuid4()}"
    body = bytes(9 * 1024 * 1024)
    await s3.put(key, body, "application/octet-stream")
    try:
        assert await s3.get(key) == body
    finally:
        await s3.delete(key)
