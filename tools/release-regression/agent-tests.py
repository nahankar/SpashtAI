"""Machine-readable unittest results; skipped tests cannot authorize a release."""
import json, sys, unittest

suite = unittest.defaultTestLoader.discover('apps/agent', pattern='test_*.py', top_level_dir='apps/agent')
result = unittest.TextTestRunner(verbosity=1).run(suite)
summary = {'run': result.testsRun, 'failures': len(result.failures), 'errors': len(result.errors),
           'skipped': len(result.skipped), 'expectedFailures': len(result.expectedFailures),
           'unexpectedSuccesses': len(result.unexpectedSuccesses)}
with open(sys.argv[1], 'w') as file: json.dump(summary, file)
sys.exit(0 if result.wasSuccessful() and result.testsRun > 0 and not result.skipped and not result.expectedFailures else 1)
