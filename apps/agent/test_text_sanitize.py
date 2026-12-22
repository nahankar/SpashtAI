import unittest

from text_sanitize import StreamingInternalBlockStripper, strip_internal_blocks


class InternalBlockSanitizerTests(unittest.TestCase):
    def test_removes_instruction_and_thinking_blocks_from_spoken_text(self):
        self.assertEqual(
            strip_internal_blocks(
                "Good work. <instructions>Private coaching context.</instructions> "
                "<thinking>Internal reasoning.</thinking> Keep practicing."
            ),
            "Good work. Keep practicing.",
        )

    def test_streaming_filter_handles_split_tags_and_unclosed_blocks(self):
        stripper = StreamingInternalBlockStripper()
        chunks = [
            "Good work. <instr",
            "uctions>Private context</instruct",
            "ions> Keep practicing. <instructions>still private",
        ]

        spoken = "".join(stripper.feed(chunk) for chunk in chunks) + stripper.flush()

        self.assertEqual(spoken, "Good work.  Keep practicing. ")


if __name__ == "__main__":
    unittest.main()
