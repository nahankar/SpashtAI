"""No network: prove the production check fails closed for role and provider failures."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location('production_role_probe', Path(__file__).resolve().parents[2] / 'tools/release-regression/production-role-probe.py')
probe = importlib.util.module_from_spec(spec); spec.loader.exec_module(probe)


class ProductionRoleProbeTest(unittest.TestCase):
    def setUp(self):
        self.request = {'target': {'roleArn':'arn:aws:iam::111111111111:role/production',
            'instanceId':'i-test','region':'us-east-1','model':'model'},'commit':'a'*40,'nonce':'test'}
        self.credentials = {'roleName':'production','instanceId':'i-test','credentials':{'AccessKeyId':'test-only'}}
        self.sts=Mock();self.sts.get_caller_identity.return_value={'Arn':'arn:aws:sts::111111111111:assumed-role/production/i-test'}
        self.runtime=Mock();self.runtime.converse_stream.return_value={'stream':[
            {'contentBlockDelta':{'delta':{'text':'READY'}}},{'messageStop':{'stopReason':'end_turn'}}],
            'ResponseMetadata':{'HTTPStatusCode':200,'RequestId':'synthetic-test'}}
        self.factory=Mock(return_value=(self.sts,self.runtime))

    def check(self): return probe.check(self.request,fetch=lambda:self.credentials,factory=self.factory)

    def test_requires_expected_instance_profile_and_real_completed_stream(self):
        result=self.check();self.assertEqual(result['outcome'],'passed')
        self.factory.assert_called_once_with(self.credentials['credentials'],'us-east-1')
        self.assertEqual(result['credentialSource'],'ec2-instance-profile')
        self.assertNotIn('credentials',result)

    def test_different_profile_or_instance_is_rejected_before_any_model_call(self):
        for key,value in [('roleName','test-role'),('instanceId','i-other')]:
            previous=self.credentials[key];self.credentials[key]=value
            with self.assertRaises(ValueError):self.check()
            self.credentials[key]=previous
        self.runtime.converse_stream.assert_not_called()

    def test_static_or_other_account_caller_is_rejected(self):
        self.sts.get_caller_identity.return_value={'Arn':'arn:aws:iam::111111111111:user/developer'}
        with self.assertRaises(ValueError):self.check()

    def test_access_denial_cannot_pass(self):
        self.runtime.converse_stream.side_effect=RuntimeError('AccessDeniedException')
        with self.assertRaises(RuntimeError):self.check()

    def test_empty_partial_blocked_or_error_stream_cannot_pass(self):
        for events in [[],[{'messageStop':{'stopReason':'max_tokens'}}],
                       [{'contentBlockDelta':{'delta':{'text':'partial'}}},{'messageStop':{'stopReason':'guardrail_intervened'}}],
                       [{'internalServerException':{'message':'failed'}}]]:
            self.runtime.converse_stream.return_value['stream']=events
            with self.assertRaises(ValueError):self.check()


if __name__=='__main__':unittest.main()
