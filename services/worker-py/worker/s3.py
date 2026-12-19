"""S3 storage for AI content and privacy exports. Run synchronous SDK calls off the event loop."""

import asyncio
import io
from datetime import datetime
from typing import TYPE_CHECKING, Literal, cast

from boto3 import client
from botocore.config import Config
from botocore.exceptions import ClientError

if TYPE_CHECKING:
    from mypy_boto3_s3.client import S3Client
    from mypy_boto3_s3.literals import BucketLocationConstraintType


class NotFound(KeyError):
    """No object under that key (S3 `NoSuchKey`)."""


class S3:
    def __init__(
        self, *, endpoint: str, region: str, access_key: str, secret_key: str, bucket: str
    ) -> None:
        self.bucket = bucket
        self._region = region
        self._client = cast(
            "S3Client",
            client(
                "s3",
                endpoint_url=endpoint or f"https://s3.{region}.amazonaws.com",
                region_name=region,
                aws_access_key_id=access_key,
                aws_secret_access_key=secret_key,
                config=Config(
                    signature_version="s3v4",
                    s3={"addressing_style": "path" if endpoint else "virtual"},
                    connect_timeout=30,
                    read_timeout=30,
                    request_checksum_calculation="when_required",
                    response_checksum_validation="when_required",
                ),
            ),
        )

    async def close(self) -> None:
        self._client.close()

    async def put(self, key: str, body: bytes, content_type: str = "application/json") -> None:
        await asyncio.to_thread(
            self._client.upload_fileobj,
            io.BytesIO(body),
            self.bucket,
            key,
            ExtraArgs={"ContentType": content_type},
        )

    async def get(self, key: str) -> bytes:
        def read() -> bytes:
            try:
                res = self._client.get_object(Bucket=self.bucket, Key=key)
            except ClientError as e:
                if _code(e) == "NoSuchKey":
                    raise NotFound(key) from e
                raise
            try:
                return res["Body"].read()
            finally:
                res["Body"].close()

        return await asyncio.to_thread(read)

    async def delete(self, key: str) -> None:
        """Idempotent: deleting a missing key succeeds (S3 answers 204 either way)."""
        await asyncio.to_thread(self._client.delete_object, Bucket=self.bucket, Key=key)

    async def list_keys(self, prefix: str, before: datetime | None = None) -> list[str]:
        """Every key under `prefix` (ListObjectsV2, all pages); with `before`, only older ones."""

        def keys() -> list[str]:
            pages = self._client.get_paginator("list_objects_v2")
            return [
                key
                for page in pages.paginate(Bucket=self.bucket, Prefix=prefix)
                for item in page.get("Contents", [])
                if (key := item.get("Key"))
                and (
                    before is None
                    or ((modified := item.get("LastModified")) is not None and modified < before)
                )
            ]

        return await asyncio.to_thread(keys)

    async def ensure_bucket(self) -> None:
        def ensure() -> None:
            try:
                self._client.head_bucket(Bucket=self.bucket)
                return
            except ClientError as e:
                if _code(e) not in ("404", "NoSuchBucket", "NotFound"):
                    raise
            try:
                if self._region == "us-east-1":
                    self._client.create_bucket(Bucket=self.bucket)
                else:
                    self._client.create_bucket(
                        Bucket=self.bucket,
                        CreateBucketConfiguration={
                            "LocationConstraint": cast("BucketLocationConstraintType", self._region)
                        },
                    )
            except ClientError as e:  # created concurrently: fine
                if _code(e) not in ("BucketAlreadyOwnedByYou", "BucketAlreadyExists"):
                    raise

        await asyncio.to_thread(ensure)


def _code(error: ClientError) -> str:
    response = cast(dict[Literal["Error"], dict[str, str]], error.response)
    return response["Error"]["Code"]
