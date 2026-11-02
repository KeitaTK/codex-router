"""Repository-owned LiteLLM request and response compatibility hooks."""
from litellm.integrations.custom_logger import CustomLogger


MUSE_SPARK_CONTRIBUTOR_MODEL = "openrouter-muse-spark-1-3-contributor"
MUSE_SPARK_CONTRIBUTOR_MAX_OUTPUT_TOKENS = 32_768
OUTPUT_TOKEN_LIMIT_FIELDS = (
    "max_output_tokens",
    "max_completion_tokens",
    "max_tokens",
)


class GrokServiceTierCallback(CustomLogger):
    async def async_pre_call_hook(self, user_api_key_dict, cache, data, call_type):
        if not isinstance(data, dict) or data.get("model") != MUSE_SPARK_CONTRIBUTOR_MODEL:
            return data
        next_data = dict(data)
        has_output_limit = False
        for field in OUTPUT_TOKEN_LIMIT_FIELDS:
            limit = next_data.get(field)
            if isinstance(limit, int) and not isinstance(limit, bool):
                has_output_limit = True
                next_data[field] = min(limit, MUSE_SPARK_CONTRIBUTOR_MAX_OUTPUT_TOKENS)
        if not has_output_limit:
            field = "max_tokens" if "messages" in next_data else "max_output_tokens"
            next_data[field] = MUSE_SPARK_CONTRIBUTOR_MAX_OUTPUT_TOKENS
        return next_data

    async def async_post_call_success_hook(self, data, user_api_key_dict, response):
        if data.get("model") != "grok-oauth-grok-4-6":
            return response
        # The OpenAI adapter retains actual upstream headers in hidden_params;
        # its Responses conversion copies those, but drops Chat service_tier.
        # Never consult request service_tier, credentials, or response text.
        hidden = getattr(response, "_hidden_params", None)
        headers = hidden.get("headers") if isinstance(hidden, dict) else None
        tier = headers.get("x-codex-router-grok-service-tier") if isinstance(headers, dict) else None
        if tier not in ("default", "priority", "unknown"):
            return response
        fields = getattr(response, "provider_specific_fields", None)
        fields = dict(fields) if isinstance(fields, dict) else {}
        fields["grok_service_tier"] = tier
        response.provider_specific_fields = fields
        if tier != "unknown":
            response.service_tier = tier
        return response


grok_service_tier_callback = GrokServiceTierCallback()
