import os
import unittest
from unittest.mock import patch

from aws_environment import remove_blank_aws_credentials
from smithy_aws_core.identity import EnvironmentCredentialsResolver
from smithy_core.exceptions import SmithyIdentityError


class AwsEnvironmentTests(unittest.IsolatedAsyncioTestCase):
    async def test_blank_deployment_keys_no_longer_shadow_role_provider(self):
        with patch.dict(os.environ, {"AWS_ACCESS_KEY_ID": "", "AWS_SECRET_ACCESS_KEY": ""}, clear=True):
            # This is the installed SDK behavior responsible for the incident.
            broken = await EnvironmentCredentialsResolver().get_identity(properties={})
            self.assertEqual(broken.access_key_id, "")
            remove_blank_aws_credentials()
            with self.assertRaises(SmithyIdentityError):
                await EnvironmentCredentialsResolver().get_identity(properties={})

    async def test_nonblank_temporary_credentials_preserved(self):
        values = {"AWS_ACCESS_KEY_ID": "test-key", "AWS_SECRET_ACCESS_KEY": "test-secret",
                  "AWS_SESSION_TOKEN": "test-token", "AWS_REGION": "us-east-1"}
        original = values.copy()
        remove_blank_aws_credentials(values)
        self.assertEqual(values, original)

    async def test_whitespace_token_removed_and_missing_credentials_not_created(self):
        values = {"AWS_SESSION_TOKEN": " \t", "AWS_REGION": "us-east-1"}
        remove_blank_aws_credentials(values)
        self.assertEqual(values, {"AWS_REGION": "us-east-1"})


if __name__ == "__main__":
    unittest.main()
