import logging

log = logging.getLogger(__name__)


class PromptRelayEncodeTimeline:
    """Timeline variant — JSON 输入，自动解析并显示为 TimeLine。每个片段包含秒数和描述词。"""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "total_seconds": ("INT", {"default": 10, "min": 1, "max": 3600}),
                "json_input": ("STRING", {"default": "[]"}),
            },
        }

    RETURN_TYPES = ("STRING", "STRING")
    RETURN_NAMES = ("提示词列表", "时长列表")
    OUTPUT_NODE = True
    FUNCTION = "execute"
    CATEGORY = "conditioning/prompt_relay"

    def execute(self, total_seconds, json_input):
        import json
        try:
            data = json.loads(json_input)
            durations = [seg.get("seconds", 0) for seg in data]
            prompts = [seg.get("prompt", "") for seg in data]
            prompts_str = json.dumps(prompts)
            durations_str = json.dumps(durations)
            log.info("[PromptRelay] TimeLine 总秒数: %s, 时长列表: %s, 提示词列表: %s", total_seconds, durations, prompts)
            return {"ui": {"text": [prompts_str, durations_str]}, "result": (prompts_str, durations_str)}
        except Exception as e:
            log.error("[PromptRelay] JSON 解析失败: %s", e)
            return {"ui": {"text": ["[]", "[]"]}, "result": ("[]", "[]")}


NODE_CLASS_MAPPINGS = {
    "PromptRelayEncodeTimeline": PromptRelayEncodeTimeline,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "PromptRelayEncodeTimeline": "Prompt Relay (TimeLine)",
}