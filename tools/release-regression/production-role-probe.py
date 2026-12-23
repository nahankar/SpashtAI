"""Small synthetic Bedrock request using IMDSv2 credentials only; never learner data.

Executed over host-key-verified SSH by the exact-commit release runner. No files,
permissions, application sessions or running processes are changed on the instance.
"""
import base64
from datetime import datetime, timezone
import json
import sys
import urllib.request


def instance_credentials():
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    base = "http://169.254.169.254/latest/"
    token = opener.open(urllib.request.Request(base + "api/token", method="PUT",
        headers={"X-aws-ec2-metadata-token-ttl-seconds": "60"}), timeout=3).read().decode()
    def get(relative):
        return opener.open(urllib.request.Request(base + "meta-data/" + relative,
            headers={"X-aws-ec2-metadata-token": token}), timeout=3).read().decode()
    role = get("iam/security-credentials/").strip()
    if not role or "/" in role or "\n" in role:
        raise ValueError("Unexpected instance profile")
    return {"roleName": role, "instanceId": get("instance-id").strip(),
            "credentials": json.loads(get("iam/security-credentials/" + role))}


def clients(credentials, region):
    import boto3
    from botocore.config import Config
    session = boto3.Session(aws_access_key_id=credentials["AccessKeyId"],
        aws_secret_access_key=credentials["SecretAccessKey"], aws_session_token=credentials["Token"],
        region_name=region)
    cfg = Config(connect_timeout=5, read_timeout=30, retries={"max_attempts": 1})
    return session.client("sts", config=cfg), session.client("bedrock-runtime", config=cfg)


def check(request, fetch=instance_credentials, factory=clients):
    expected = request["target"]
    identity = fetch()
    role = expected["roleArn"].split("/")[-1]
    if identity["roleName"] != role or identity["instanceId"] != expected["instanceId"]:
        raise ValueError("Unexpected production instance or profile")
    sts, runtime = factory(identity["credentials"], expected["region"])
    account = expected["roleArn"].split(":")[4]
    wanted = f"arn:aws:sts::{account}:assumed-role/{role}/{expected['instanceId']}"
    caller = sts.get_caller_identity()["Arn"]
    if caller != wanted:
        raise ValueError("Unexpected AWS caller; static/test credentials are not accepted")
    response = runtime.converse_stream(modelId=expected["model"],
        messages=[{"role": "user", "content": [{"text": "Reply with the single word READY."}]}],
        inferenceConfig={"maxTokens": 16, "temperature": 0})
    chars, stop = 0, None
    try:
        for event in response["stream"]:
            if any(key.endswith("Exception") for key in event):
                raise ValueError("Bedrock returned a stream error")
            chars += len(event.get("contentBlockDelta", {}).get("delta", {}).get("text", "").strip())
            if "messageStop" in event:
                stop = event["messageStop"].get("stopReason")
    finally:
        close = getattr(response["stream"], "close", None)
        if close: close()
    if response["ResponseMetadata"]["HTTPStatusCode"] != 200 or not chars or stop != "end_turn":
        raise ValueError("Bedrock did not produce a complete response")
    return {"schema": 1, "outcome": "passed", "credentialSource": "ec2-instance-profile",
        "roleArn": expected["roleArn"], "callerArn": caller, "instanceId": identity["instanceId"],
        "region": expected["region"], "model": expected["model"], "commit": request["commit"],
        "nonce": request["nonce"], "streamedResponseReceived": True, "stopReason": stop,
        "requestId": response["ResponseMetadata"]["RequestId"],
        "checkedAt": datetime.now(timezone.utc).isoformat()}


if __name__ == "__main__":
    try:
        request = json.loads(base64.b64decode(sys.argv[1], validate=True))
        print(json.dumps(check(request)))
    except Exception as error:
        response = getattr(error, "response", {})
        code = response.get("Error", {}).get("Code", "PRODUCTION_ROLE_CHECK_FAILED") if isinstance(response, dict) else "PRODUCTION_ROLE_CHECK_FAILED"
        # Keep exception text, credential material and model output out of evidence/console.
        print(json.dumps({"schema": 1, "outcome": "blocked", "code": code}))
        sys.exit(1)
