"""Prepare and check the dedicated Paperclip object store (ORGFOLD-158)."""

import asyncio
import json
import os
import re

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError
from worker.s3 import S3

LOCAL_ENDPOINT = "http://s3:8333"
BUCKET_ACTIONS = [
    "s3:ListBucket",
    "s3:GetBucketLocation",
    "s3:ListBucketMultipartUploads",
]
OBJECT_ACTIONS = [
    "s3:GetObject",
    "s3:PutObject",
    "s3:DeleteObject",
    "s3:AbortMultipartUpload",
    "s3:ListMultipartUploadParts",
]


def on_box(bucket: str, region: str, key: str, secret: str) -> None:
    admin_key = os.environ["S3_ACCESS_KEY_ID"]
    admin_secret = os.environ["S3_SECRET_ACCESS_KEY"]
    asyncio.run(
        S3(
            endpoint=LOCAL_ENDPOINT,
            region=region,
            access_key=admin_key,
            secret_key=admin_secret,
            bucket=bucket,
        ).ensure_bucket()
    )
    iam = boto3.client(
        "iam",
        endpoint_url=LOCAL_ENDPOINT,
        region_name=region,
        aws_access_key_id=admin_key,
        aws_secret_access_key=admin_secret,
    )
    try:
        iam.create_user(UserName="orgfold-paperclip")
    except iam.exceptions.EntityAlreadyExistsException:
        pass
    arn = f"arn:aws:s3:::{bucket}"
    iam.put_user_policy(
        UserName="orgfold-paperclip",
        PolicyName="paperclip-bucket",
        PolicyDocument=json.dumps(
            {
                "Version": "2012-10-17",
                "Statement": [
                    {"Effect": "Allow", "Action": BUCKET_ACTIONS, "Resource": arn},
                    {
                        "Effect": "Allow",
                        "Action": OBJECT_ACTIONS,
                        "Resource": f"{arn}/*",
                    },
                ],
            }
        ),
    )
    keys = iam.list_access_keys(UserName="orgfold-paperclip")["AccessKeyMetadata"]
    if any(item["AccessKeyId"] == key for item in keys):
        return

    # SeaweedFS extends this IAM request so setup can keep the SOPS-generated key pair.
    def use_generated_key(params, **_kwargs):
        params["body"].update(AccessKeyId=key, SecretAccessKey=secret)

    iam.meta.events.register("before-call.iam.CreateAccessKey", use_generated_key)
    try:
        iam.create_access_key(UserName="orgfold-paperclip")
    except iam.exceptions.EntityAlreadyExistsException:
        # A concurrent initializer can have created this key. Verify it below.
        pass


def main() -> None:
    env = os.environ
    bucket = env.get("PAPERCLIP_S3_BUCKET", "paperclip")
    region = env.get("S3_REGION", "us-east-1")
    endpoint = (env.get("S3_ENDPOINT") or "").rstrip("/")
    key = env.get("PAPERCLIP_S3_ACCESS_KEY_ID")
    secret = env.get("PAPERCLIP_S3_SECRET_ACCESS_KEY")
    if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", bucket):
        raise SystemExit("Set PAPERCLIP_S3_BUCKET to a valid dedicated S3 bucket name.")
    reserved = {
        env.get("S3_BUCKET", "attachments"),
        env.get("AI_CONTENT_BUCKET", "ai-calls"),
        env.get("DOCMOST_S3_BUCKET", "docmost"),
        "langfuse",
        env.get("CHATWOOT_STORAGE_BUCKET", "chatwoot"),
    }
    if bucket in reserved:
        raise SystemExit(
            "Paperclip requires its own bucket, separate from other stack services."
        )
    if (
        not key
        or not secret
        or key == env.get("S3_ACCESS_KEY_ID")
        or secret == env.get("S3_SECRET_ACCESS_KEY")
    ):
        raise SystemExit(
            "Set distinct bucket-scoped PAPERCLIP_S3 credentials in the encrypted env."
        )
    try:
        if endpoint == LOCAL_ENDPOINT:
            on_box(bucket, region, key, secret)
        s3 = boto3.client(
            "s3",
            endpoint_url=endpoint or None,
            region_name=region,
            aws_access_key_id=key,
            aws_secret_access_key=secret,
            config=Config(
                s3={"addressing_style": "path"},
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )
        s3.head_bucket(Bucket=bucket)
    except ClientError as error:
        code = error.response["Error"]["Code"]
        raise SystemExit(
            f"Paperclip S3 setup failed ({code}). Check the dedicated bucket and scoped keys."
        ) from None


if __name__ == "__main__":
    main()
