"""Keep empty deployment placeholders out of AWS credential provider chains."""

import os
from collections.abc import MutableMapping


def remove_blank_aws_credentials(environ: MutableMapping[str, str] | None = None) -> None:
    """Let the SDK resolve its normal role/profile when credentials are blank.

    Smithy's environment resolver treats empty strings as explicit credentials,
    unlike botocore. Never replace a nonblank credential or fetch/cache role keys.
    """
    values = os.environ if environ is None else environ
    for key in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"):
        if key in values and not values[key].strip():
            del values[key]
