//! Bidirectional AI protocol translation (Anthropic Messages <-> OpenAI Chat,
//! plus outbound OpenAI Responses & Gemini GenerateContent) for both JSON and SSE streams.

use std::collections::BTreeMap;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::config::{TokenUsage, WireProtocol};
use crate::error::{HarnessError, Result};

/// Normalized role in the internal canonical conversation representation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CanonicalRole {
    User,
    Assistant,
    Tool,
}

/// Normalized stop / finish reason across protocols.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CanonicalStopReason {
    #[default]
    EndTurn,
    MaxTokens,
    StopSequence,
    ToolUse,
    Other(String),
}

impl CanonicalStopReason {
    /// Converts to Anthropic `stop_reason` string.
    pub fn to_anthropic(&self) -> String {
        match self {
            Self::EndTurn => "end_turn".to_string(),
            Self::MaxTokens => "max_tokens".to_string(),
            Self::StopSequence => "stop_sequence".to_string(),
            Self::ToolUse => "tool_use".to_string(),
            Self::Other(s) => s.clone(),
        }
    }

    /// Converts to OpenAI `finish_reason` string.
    pub fn to_openai(&self) -> String {
        match self {
            Self::EndTurn => "stop".to_string(),
            Self::MaxTokens => "length".to_string(),
            Self::StopSequence => "stop".to_string(),
            Self::ToolUse => "tool_calls".to_string(),
            Self::Other(s) => s.clone(),
        }
    }

    /// Parses an Anthropic `stop_reason` value.
    pub fn from_anthropic(raw: Option<&str>) -> Self {
        match raw.unwrap_or("end_turn") {
            "end_turn" | "stop" => Self::EndTurn,
            "max_tokens" | "length" => Self::MaxTokens,
            "stop_sequence" => Self::StopSequence,
            "tool_use" => Self::ToolUse,
            other => Self::Other(other.to_string()),
        }
    }

    /// Parses an OpenAI `finish_reason` value.
    pub fn from_openai(raw: Option<&str>) -> Self {
        match raw.unwrap_or("stop") {
            "stop" | "end_turn" => Self::EndTurn,
            "length" | "max_tokens" => Self::MaxTokens,
            "tool_calls" | "function_call" => Self::ToolUse,
            other => Self::Other(other.to_string()),
        }
    }

    /// Parses a Gemini `finishReason` value.
    pub fn from_gemini(raw: Option<&str>) -> Self {
        match raw.unwrap_or("STOP") {
            "STOP" => Self::EndTurn,
            "MAX_TOKENS" => Self::MaxTokens,
            other => Self::Other(other.to_ascii_lowercase()),
        }
    }
}

/// Content unit inside a [`CanonicalMessage`] or [`CanonicalResponse`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CanonicalContentBlock {
    Text {
        text: String,
    },
    Thinking {
        thinking: String,
        #[serde(default)]
        signature: Option<String>,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        tool_use_id: String,
        content: String,
        is_error: bool,
    },
}

/// Single conversation message in canonical form.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CanonicalMessage {
    pub role: CanonicalRole,
    pub blocks: Vec<CanonicalContentBlock>,
}

impl CanonicalMessage {
    /// Creates a plain-text canonical message.
    pub fn text(role: CanonicalRole, text: impl Into<String>) -> Self {
        Self {
            role,
            blocks: vec![CanonicalContentBlock::Text { text: text.into() }],
        }
    }
}

/// Tool definition normalized across OpenAI & Anthropic.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CanonicalTool {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
}

/// Protocol-neutral inference request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CanonicalRequest {
    pub model: String,
    pub system: Option<String>,
    pub messages: Vec<CanonicalMessage>,
    pub tools: Vec<CanonicalTool>,
    pub max_tokens: Option<u32>,
    pub temperature: Option<f32>,
    pub top_p: Option<f32>,
    pub stop_sequences: Vec<String>,
    pub stream: bool,
}

/// Protocol-neutral non-streaming inference response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CanonicalResponse {
    pub id: String,
    pub model: String,
    pub blocks: Vec<CanonicalContentBlock>,
    pub stop_reason: CanonicalStopReason,
    pub usage: TokenUsage,
}

impl CanonicalResponse {
    /// Joins all text blocks in the response into a single string.
    pub fn combined_text(&self) -> String {
        self.blocks
            .iter()
            .filter_map(|b| match b {
                CanonicalContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("")
    }

    /// Joins all thinking/reasoning blocks in the response into a single string.
    pub fn combined_thinking(&self) -> String {
        self.blocks
            .iter()
            .filter_map(|b| match b {
                CanonicalContentBlock::Thinking { thinking, .. } => Some(thinking.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("")
    }
}

/// Protocol-neutral incremental streaming event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanonicalStreamEvent {
    Start {
        id: String,
        model: String,
        input_tokens: u64,
    },
    ThinkingDelta(String),
    TextDelta(String),
    ToolUseStart {
        index: usize,
        id: String,
        name: String,
    },
    ToolUseInputDelta {
        index: usize,
        partial_json: String,
    },
    ToolUseStop {
        index: usize,
    },
    Done {
        stop_reason: CanonicalStopReason,
        usage: TokenUsage,
    },
}

/// Resolves the concrete upstream HTTP endpoint URL for a provider and target protocol.
pub fn resolve_upstream_endpoint(
    base_url: &str,
    protocol: WireProtocol,
    upstream_model: &str,
    stream: bool,
) -> String {
    let base = base_url.trim().trim_end_matches('/');
    match protocol {
        WireProtocol::OpenAiChat => {
            if base.ends_with("/chat/completions") {
                base.to_string()
            } else if base.ends_with("/v1") {
                format!("{base}/chat/completions")
            } else {
                format!("{base}/v1/chat/completions")
            }
        }
        WireProtocol::OpenAiResponses => {
            if base.ends_with("/responses") {
                base.to_string()
            } else if base.ends_with("/v1") {
                format!("{base}/responses")
            } else {
                format!("{base}/v1/responses")
            }
        }
        WireProtocol::AnthropicMessages => {
            if base.ends_with("/messages") {
                base.to_string()
            } else if base.ends_with("/v1") {
                format!("{base}/messages")
            } else {
                format!("{base}/v1/messages")
            }
        }
        WireProtocol::GeminiGenerate => {
            let action = if stream {
                "streamGenerateContent?alt=sse"
            } else {
                "generateContent"
            };
            if base.contains(":generateContent") || base.contains(":streamGenerateContent") {
                base.to_string()
            } else if base.ends_with("/v1beta") || base.ends_with("/v1") {
                format!("{base}/models/{upstream_model}:{action}")
            } else {
                format!("{base}/v1beta/models/{upstream_model}:{action}")
            }
        }
    }
}

/// Extracts plain text from either a JSON string or an array of `{type: "text", text: "..."}` blocks.
fn extract_text_content(val: &Value) -> String {
    match val {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .filter_map(|item| {
                item.as_str()
                    .map(ToString::to_string)
                    .or_else(|| item.get("text").and_then(Value::as_str).map(ToString::to_string))
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// Parses an inbound Anthropic `/v1/messages` JSON request into [`CanonicalRequest`].
pub fn parse_anthropic_request(body: &Value) -> Result<CanonicalRequest> {
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let system = body.get("system").and_then(|s| {
        let text = extract_text_content(s);
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    });

    let raw_messages = body
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| HarnessError::Protocol("anthropic request missing `messages` array".into()))?;

    let mut messages = Vec::with_capacity(raw_messages.len());
    for msg in raw_messages {
        let role_str = msg.get("role").and_then(Value::as_str).unwrap_or("user");
        let role = match role_str {
            "assistant" => CanonicalRole::Assistant,
            _ => CanonicalRole::User,
        };
        let mut blocks = Vec::new();
        match msg.get("content") {
            Some(Value::String(text)) => {
                blocks.push(CanonicalContentBlock::Text { text: text.clone() });
            }
            Some(Value::Array(arr)) => {
                for item in arr {
                    let btype = item.get("type").and_then(Value::as_str).unwrap_or("text");
                    match btype {
                        "text" => {
                            if let Some(text) = item.get("text").and_then(Value::as_str) {
                                blocks.push(CanonicalContentBlock::Text {
                                    text: text.to_string(),
                                });
                            }
                        }
                        "thinking" => {
                            if let Some(thinking) = item.get("thinking").and_then(Value::as_str) {
                                blocks.push(CanonicalContentBlock::Thinking {
                                    thinking: thinking.to_string(),
                                    signature: item
                                        .get("signature")
                                        .and_then(Value::as_str)
                                        .map(ToString::to_string),
                                });
                            }
                        }
                        "tool_use" => {
                            let id = item
                                .get("id")
                                .and_then(Value::as_str)
                                .map(ToString::to_string)
                                .unwrap_or_else(|| format!("toolu_{}", Uuid::new_v4().simple()));
                            let name = item
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("unknown_tool")
                                .to_string();
                            let input = item.get("input").cloned().unwrap_or_else(|| json!({}));
                            blocks.push(CanonicalContentBlock::ToolUse { id, name, input });
                        }
                        "tool_result" => {
                            let tool_use_id = item
                                .get("tool_use_id")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            let content = item
                                .get("content")
                                .map(extract_text_content)
                                .unwrap_or_default();
                            let is_error = item
                                .get("is_error")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            blocks.push(CanonicalContentBlock::ToolResult {
                                tool_use_id,
                                content,
                                is_error,
                            });
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        messages.push(CanonicalMessage { role, blocks });
    }

    let mut tools = Vec::new();
    if let Some(raw_tools) = body.get("tools").and_then(Value::as_array) {
        for tool in raw_tools {
            if let Some(name) = tool.get("name").and_then(Value::as_str) {
                tools.push(CanonicalTool {
                    name: name.to_string(),
                    description: tool
                        .get("description")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    input_schema: tool
                        .get("input_schema")
                        .cloned()
                        .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
                });
            }
        }
    }

    let stop_sequences = body
        .get("stop_sequences")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();

    Ok(CanonicalRequest {
        model,
        system,
        messages,
        tools,
        max_tokens: body
            .get("max_tokens")
            .and_then(Value::as_u64)
            .map(|n| n as u32),
        temperature: body
            .get("temperature")
            .and_then(Value::as_f64)
            .map(|n| n as f32),
        top_p: body.get("top_p").and_then(Value::as_f64).map(|n| n as f32),
        stop_sequences,
        stream: body.get("stream").and_then(Value::as_bool).unwrap_or(false),
    })
}

/// Parses an inbound OpenAI `/v1/chat/completions` JSON request into [`CanonicalRequest`].
pub fn parse_openai_chat_request(body: &Value) -> Result<CanonicalRequest> {
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let raw_messages = body
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            HarnessError::Protocol("openai chat request missing `messages` array".into())
        })?;

    let mut system_parts = Vec::new();
    let mut messages = Vec::with_capacity(raw_messages.len());

    for msg in raw_messages {
        let role_str = msg.get("role").and_then(Value::as_str).unwrap_or("user");
        match role_str {
            "system" | "developer" => {
                if let Some(content) = msg.get("content") {
                    let text = extract_text_content(content);
                    if !text.is_empty() {
                        system_parts.push(text);
                    }
                }
            }
            "tool" => {
                let tool_use_id = msg
                    .get("tool_call_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let content = msg
                    .get("content")
                    .map(extract_text_content)
                    .unwrap_or_default();
                messages.push(CanonicalMessage {
                    role: CanonicalRole::Tool,
                    blocks: vec![CanonicalContentBlock::ToolResult {
                        tool_use_id,
                        content,
                        is_error: false,
                    }],
                });
            }
            "assistant" => {
                let mut blocks = Vec::new();
                if let Some(reasoning) = msg
                    .get("reasoning_content")
                    .or_else(|| msg.get("reasoning"))
                    .and_then(Value::as_str)
                {
                    if !reasoning.is_empty() {
                        blocks.push(CanonicalContentBlock::Thinking {
                            thinking: reasoning.to_string(),
                            signature: None,
                        });
                    }
                }
                if let Some(content) = msg.get("content") {
                    let text = extract_text_content(content);
                    if !text.is_empty() {
                        blocks.push(CanonicalContentBlock::Text { text });
                    }
                }
                if let Some(tool_calls) = msg.get("tool_calls").and_then(Value::as_array) {
                    for tc in tool_calls {
                        let id = tc
                            .get("id")
                            .and_then(Value::as_str)
                            .map(ToString::to_string)
                            .unwrap_or_else(|| format!("call_{}", Uuid::new_v4().simple()));
                        let func = tc.get("function");
                        let name = func
                            .and_then(|f| f.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or("unknown_tool")
                            .to_string();
                        let args_raw = func
                            .and_then(|f| f.get("arguments"))
                            .and_then(Value::as_str)
                            .unwrap_or("{}");
                        let input = serde_json::from_str::<Value>(args_raw)
                            .unwrap_or_else(|_| json!({ "raw": args_raw }));
                        blocks.push(CanonicalContentBlock::ToolUse { id, name, input });
                    }
                }
                messages.push(CanonicalMessage {
                    role: CanonicalRole::Assistant,
                    blocks,
                });
            }
            _ => {
                let text = msg
                    .get("content")
                    .map(extract_text_content)
                    .unwrap_or_default();
                messages.push(CanonicalMessage::text(CanonicalRole::User, text));
            }
        }
    }

    let mut tools = Vec::new();
    if let Some(raw_tools) = body.get("tools").and_then(Value::as_array) {
        for tool in raw_tools {
            if let Some(func) = tool.get("function") {
                if let Some(name) = func.get("name").and_then(Value::as_str) {
                    tools.push(CanonicalTool {
                        name: name.to_string(),
                        description: func
                            .get("description")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        input_schema: func
                            .get("parameters")
                            .cloned()
                            .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
                    });
                }
            }
        }
    }

    let stop_sequences = match body.get("stop") {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .map(ToString::to_string)
            .collect(),
        _ => Vec::new(),
    };

    let max_tokens = body
        .get("max_completion_tokens")
        .or_else(|| body.get("max_tokens"))
        .and_then(Value::as_u64)
        .map(|n| n as u32);

    Ok(CanonicalRequest {
        model,
        system: if system_parts.is_empty() {
            None
        } else {
            Some(system_parts.join("\n\n"))
        },
        messages,
        tools,
        max_tokens,
        temperature: body
            .get("temperature")
            .and_then(Value::as_f64)
            .map(|n| n as f32),
        top_p: body.get("top_p").and_then(Value::as_f64).map(|n| n as f32),
        stop_sequences,
        stream: body.get("stream").and_then(Value::as_bool).unwrap_or(false),
    })
}

/// Builds an outbound request payload for any supported [`WireProtocol`].
pub fn build_upstream_request(
    protocol: WireProtocol,
    req: &CanonicalRequest,
    upstream_model: &str,
) -> Value {
    match protocol {
        WireProtocol::OpenAiChat => build_openai_chat_request(req, upstream_model),
        WireProtocol::OpenAiResponses => build_openai_responses_request(req, upstream_model),
        WireProtocol::AnthropicMessages => build_anthropic_request(req, upstream_model),
        WireProtocol::GeminiGenerate => build_gemini_request(req, upstream_model),
    }
}

/// Translates [`CanonicalRequest`] to Anthropic `/v1/messages` JSON.
pub fn build_anthropic_request(req: &CanonicalRequest, upstream_model: &str) -> Value {
    let mut obj = Map::new();
    obj.insert("model".into(), json!(upstream_model));
    obj.insert("max_tokens".into(), json!(req.max_tokens.unwrap_or(4096)));
    obj.insert("stream".into(), json!(req.stream));

    if let Some(sys) = &req.system {
        if !sys.trim().is_empty() {
            obj.insert("system".into(), json!(sys));
        }
    }
    if let Some(temp) = req.temperature {
        obj.insert("temperature".into(), json!(temp));
    }
    if let Some(top_p) = req.top_p {
        obj.insert("top_p".into(), json!(top_p));
    }
    if !req.stop_sequences.is_empty() {
        obj.insert("stop_sequences".into(), json!(req.stop_sequences));
    }

    let mut grouped: Vec<(&'static str, Vec<Value>)> = Vec::new();
    for msg in &req.messages {
        let role = match msg.role {
            CanonicalRole::Assistant => "assistant",
            CanonicalRole::User | CanonicalRole::Tool => "user",
        };
        let mut content_blocks = Vec::new();
        for block in &msg.blocks {
            match block {
                CanonicalContentBlock::Text { text } => {
                    content_blocks.push(json!({ "type": "text", "text": text }));
                }
                CanonicalContentBlock::Thinking {
                    thinking,
                    signature,
                } => {
                    if let Some(sig) = signature.as_deref().filter(|s| !s.is_empty()) {
                        content_blocks.push(json!({
                            "type": "thinking",
                            "thinking": thinking,
                            "signature": sig
                        }));
                    }
                }
                CanonicalContentBlock::ToolUse { id, name, input } => {
                    content_blocks.push(json!({
                        "type": "tool_use",
                        "id": id,
                        "name": name,
                        "input": input
                    }));
                }
                CanonicalContentBlock::ToolResult {
                    tool_use_id,
                    content,
                    is_error,
                } => {
                    content_blocks.push(json!({
                        "type": "tool_result",
                        "tool_use_id": tool_use_id,
                        "content": content,
                        "is_error": is_error
                    }));
                }
            }
        }
        if content_blocks.is_empty() {
            continue;
        }
        // Anthropic requires strictly alternating user/assistant turns, so merge consecutive same-role messages
        // (e.g. parallel OpenAI `role: "tool"` responses).
        if let Some((last_role, last_blocks)) = grouped.last_mut() {
            if *last_role == role {
                last_blocks.extend(content_blocks);
                continue;
            }
        }
        grouped.push((role, content_blocks));
    }

    let msgs: Vec<Value> = grouped
        .into_iter()
        .map(|(role, blocks)| {
            if blocks.len() == 1 && blocks[0].get("type").and_then(Value::as_str) == Some("text") {
                let text = blocks[0]
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                json!({ "role": role, "content": text })
            } else {
                json!({ "role": role, "content": blocks })
            }
        })
        .collect();
    obj.insert("messages".into(), Value::Array(msgs));

    if !req.tools.is_empty() {
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                let mut m = Map::new();
                m.insert("name".into(), json!(t.name));
                if let Some(desc) = &t.description {
                    m.insert("description".into(), json!(desc));
                }
                m.insert("input_schema".into(), t.input_schema.clone());
                Value::Object(m)
            })
            .collect();
        obj.insert("tools".into(), Value::Array(tools));
    }

    Value::Object(obj)
}

/// Translates [`CanonicalRequest`] to OpenAI `/v1/chat/completions` JSON.
pub fn build_openai_chat_request(req: &CanonicalRequest, upstream_model: &str) -> Value {
    let mut obj = Map::new();
    obj.insert("model".into(), json!(upstream_model));
    obj.insert("stream".into(), json!(req.stream));
    if req.stream {
        obj.insert("stream_options".into(), json!({ "include_usage": true }));
    }
    if let Some(max_tokens) = req.max_tokens {
        obj.insert("max_tokens".into(), json!(max_tokens));
    }
    let model_lc = upstream_model.to_ascii_lowercase();
    let is_reasoning_model = model_lc.starts_with("o1")
        || model_lc.starts_with("o3")
        || model_lc.starts_with("o4");
    if !is_reasoning_model {
        if let Some(temp) = req.temperature {
            obj.insert("temperature".into(), json!(temp));
        }
        if let Some(top_p) = req.top_p {
            obj.insert("top_p".into(), json!(top_p));
        }
    }
    if !req.stop_sequences.is_empty() {
        obj.insert("stop".into(), json!(req.stop_sequences));
    }

    let mut msgs = Vec::new();
    if let Some(sys) = &req.system {
        if !sys.trim().is_empty() {
            msgs.push(json!({ "role": "system", "content": sys }));
        }
    }

    for msg in &req.messages {
        match msg.role {
            CanonicalRole::Assistant => {
                let mut texts = Vec::new();
                let mut thinkings = Vec::new();
                let mut tool_calls = Vec::new();
                for block in &msg.blocks {
                    match block {
                        CanonicalContentBlock::Text { text } => texts.push(text.as_str()),
                        CanonicalContentBlock::Thinking { thinking, .. } => {
                            if !thinking.is_empty() {
                                thinkings.push(thinking.as_str());
                            }
                        }
                        CanonicalContentBlock::ToolUse { id, name, input } => {
                            let arguments = serde_json::to_string(input).unwrap_or_else(|_| "{}".into());
                            tool_calls.push(json!({
                                "id": id,
                                "type": "function",
                                "function": {
                                    "name": name,
                                    "arguments": arguments
                                }
                            }));
                        }
                        CanonicalContentBlock::ToolResult { .. } => {}
                    }
                }
                let mut m = Map::new();
                m.insert("role".into(), json!("assistant"));
                if texts.is_empty() && !tool_calls.is_empty() {
                    m.insert("content".into(), Value::Null);
                } else {
                    m.insert("content".into(), json!(texts.join("\n")));
                }
                // DeepSeek reasoner requires reasoning_content on assistant messages carrying tool_calls.
                if !tool_calls.is_empty() && !thinkings.is_empty() {
                    m.insert("reasoning_content".into(), json!(thinkings.join("")));
                }
                if !tool_calls.is_empty() {
                    m.insert("tool_calls".into(), Value::Array(tool_calls));
                }
                msgs.push(Value::Object(m));
            }
            CanonicalRole::User | CanonicalRole::Tool => {
                let mut user_texts = Vec::new();
                for block in &msg.blocks {
                    match block {
                        CanonicalContentBlock::ToolResult {
                            tool_use_id,
                            content,
                            ..
                        } => {
                            msgs.push(json!({
                                "role": "tool",
                                "tool_call_id": tool_use_id,
                                "content": content
                            }));
                        }
                        CanonicalContentBlock::Text { text } => user_texts.push(text.as_str()),
                        CanonicalContentBlock::Thinking { .. }
                        | CanonicalContentBlock::ToolUse { .. } => {}
                    }
                }
                if !user_texts.is_empty() {
                    msgs.push(json!({
                        "role": "user",
                        "content": user_texts.join("\n")
                    }));
                }
            }
        }
    }
    obj.insert("messages".into(), Value::Array(msgs));

    if !req.tools.is_empty() {
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                let mut func = Map::new();
                func.insert("name".into(), json!(t.name));
                if let Some(desc) = &t.description {
                    func.insert("description".into(), json!(desc));
                }
                func.insert("parameters".into(), t.input_schema.clone());
                json!({
                    "type": "function",
                    "function": Value::Object(func)
                })
            })
            .collect();
        obj.insert("tools".into(), Value::Array(tools));
    }

    Value::Object(obj)
}

/// Translates [`CanonicalRequest`] to OpenAI `/v1/responses` JSON with full tool-calling support.
pub fn build_openai_responses_request(req: &CanonicalRequest, upstream_model: &str) -> Value {
    let mut obj = Map::new();
    obj.insert("model".into(), json!(upstream_model));
    obj.insert("stream".into(), json!(req.stream));
    if let Some(sys) = &req.system {
        if !sys.trim().is_empty() {
            obj.insert("instructions".into(), json!(sys));
        }
    }
    if let Some(max_tokens) = req.max_tokens {
        obj.insert("max_output_tokens".into(), json!(max_tokens));
    }
    let model_lc = upstream_model.to_ascii_lowercase();
    if !(model_lc.starts_with("o1") || model_lc.starts_with("o3") || model_lc.starts_with("o4")) {
        if let Some(temp) = req.temperature {
            obj.insert("temperature".into(), json!(temp));
        }
    }

    let mut input = Vec::new();
    for msg in &req.messages {
        let role = match msg.role {
            CanonicalRole::Assistant => "assistant",
            CanonicalRole::User | CanonicalRole::Tool => "user",
        };
        let mut text_parts = Vec::new();
        for b in &msg.blocks {
            match b {
                CanonicalContentBlock::Text { text } => {
                    if !text.is_empty() {
                        text_parts.push(text.clone());
                    }
                }
                CanonicalContentBlock::Thinking { .. } => {}
                CanonicalContentBlock::ToolUse { id, name, input: args } => {
                    if !text_parts.is_empty() {
                        let content_type = if role == "assistant" {
                            "output_text"
                        } else {
                            "input_text"
                        };
                        input.push(json!({
                            "role": role,
                            "content": [{ "type": content_type, "text": text_parts.join("\n") }]
                        }));
                        text_parts.clear();
                    }
                    let arguments = serde_json::to_string(args).unwrap_or_else(|_| "{}".into());
                    input.push(json!({
                        "type": "function_call",
                        "call_id": id,
                        "name": name,
                        "arguments": arguments
                    }));
                }
                CanonicalContentBlock::ToolResult {
                    tool_use_id,
                    content,
                    ..
                } => {
                    if !text_parts.is_empty() {
                        input.push(json!({
                            "role": role,
                            "content": [{ "type": "input_text", "text": text_parts.join("\n") }]
                        }));
                        text_parts.clear();
                    }
                    input.push(json!({
                        "type": "function_call_output",
                        "call_id": tool_use_id,
                        "output": content
                    }));
                }
            }
        }
        if !text_parts.is_empty() {
            let content_type = if role == "assistant" {
                "output_text"
            } else {
                "input_text"
            };
            input.push(json!({
                "role": role,
                "content": [{ "type": content_type, "text": text_parts.join("\n") }]
            }));
        }
    }
    obj.insert("input".into(), Value::Array(input));

    if !req.tools.is_empty() {
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                let mut func = Map::new();
                func.insert("type".into(), json!("function"));
                func.insert("name".into(), json!(t.name));
                if let Some(desc) = &t.description {
                    func.insert("description".into(), json!(desc));
                }
                func.insert("parameters".into(), t.input_schema.clone());
                Value::Object(func)
            })
            .collect();
        obj.insert("tools".into(), Value::Array(tools));
    }

    Value::Object(obj)
}

/// Recursively strips JSON Schema fields rejected by Gemini `functionDeclarations`.
fn sanitize_gemini_schema(schema: &Value) -> Value {
    match schema {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if matches!(
                    k.as_str(),
                    "$schema" | "additionalProperties" | "default" | "$id" | "examples"
                ) {
                    continue;
                }
                out.insert(k.clone(), sanitize_gemini_schema(v));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(sanitize_gemini_schema).collect()),
        other => other.clone(),
    }
}

/// Translates [`CanonicalRequest`] to Gemini `generateContent` JSON with full tool-calling support.
pub fn build_gemini_request(req: &CanonicalRequest, _upstream_model: &str) -> Value {
    let mut obj = Map::new();
    if let Some(sys) = &req.system {
        if !sys.trim().is_empty() {
            obj.insert(
                "systemInstruction".into(),
                json!({ "parts": [{ "text": sys }] }),
            );
        }
    }

    // Track tool_use_id -> function name so ToolResult blocks resolve their Gemini functionResponse.name.
    let mut tool_name_by_id: BTreeMap<String, String> = BTreeMap::new();
    for msg in &req.messages {
        for b in &msg.blocks {
            if let CanonicalContentBlock::ToolUse { id, name, .. } = b {
                tool_name_by_id.insert(id.clone(), name.clone());
            }
        }
    }

    let mut contents = Vec::new();
    for msg in &req.messages {
        let role = match msg.role {
            CanonicalRole::Assistant => "model",
            CanonicalRole::User | CanonicalRole::Tool => "user",
        };
        let mut parts = Vec::new();
        for b in &msg.blocks {
            match b {
                CanonicalContentBlock::Text { text } => {
                    if !text.is_empty() {
                        parts.push(json!({ "text": text }));
                    }
                }
                CanonicalContentBlock::Thinking { .. } => {}
                CanonicalContentBlock::ToolUse { name, input, .. } => {
                    parts.push(json!({
                        "functionCall": {
                            "name": name,
                            "args": input
                        }
                    }));
                }
                CanonicalContentBlock::ToolResult {
                    tool_use_id,
                    content,
                    is_error,
                } => {
                    let fn_name = tool_name_by_id
                        .get(tool_use_id)
                        .cloned()
                        .unwrap_or_else(|| "tool".to_string());
                    parts.push(json!({
                        "functionResponse": {
                            "name": fn_name,
                            "response": {
                                "content": content,
                                "is_error": is_error
                            }
                        }
                    }));
                }
            }
        }
        if !parts.is_empty() {
            contents.push(json!({ "role": role, "parts": parts }));
        }
    }
    obj.insert("contents".into(), Value::Array(contents));

    if !req.tools.is_empty() {
        let declarations: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                let mut decl = Map::new();
                decl.insert("name".into(), json!(t.name));
                if let Some(desc) = &t.description {
                    decl.insert("description".into(), json!(desc));
                }
                decl.insert("parameters".into(), sanitize_gemini_schema(&t.input_schema));
                Value::Object(decl)
            })
            .collect();
        obj.insert(
            "tools".into(),
            json!([{ "functionDeclarations": declarations }]),
        );
    }

    let mut gen_cfg = Map::new();
    if let Some(max_tokens) = req.max_tokens {
        gen_cfg.insert("maxOutputTokens".into(), json!(max_tokens));
    }
    if let Some(temp) = req.temperature {
        gen_cfg.insert("temperature".into(), json!(temp));
    }
    if let Some(top_p) = req.top_p {
        gen_cfg.insert("topP".into(), json!(top_p));
    }
    if !req.stop_sequences.is_empty() {
        gen_cfg.insert("stopSequences".into(), json!(req.stop_sequences));
    }
    if !gen_cfg.is_empty() {
        obj.insert("generationConfig".into(), Value::Object(gen_cfg));
    }

    Value::Object(obj)
}

/// Parses a non-streaming upstream JSON response for the given [`WireProtocol`].
pub fn parse_upstream_response(
    protocol: WireProtocol,
    body: &Value,
    fallback_model: &str,
) -> Result<CanonicalResponse> {
    match protocol {
        WireProtocol::OpenAiChat => parse_openai_chat_response(body, fallback_model),
        WireProtocol::OpenAiResponses => parse_openai_responses_response(body, fallback_model),
        WireProtocol::AnthropicMessages => parse_anthropic_response(body, fallback_model),
        WireProtocol::GeminiGenerate => parse_gemini_response(body, fallback_model),
    }
}

/// Parses an Anthropic `/v1/messages` JSON response.
pub fn parse_anthropic_response(body: &Value, fallback_model: &str) -> Result<CanonicalResponse> {
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("msg_{}", Uuid::new_v4().simple()));
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or(fallback_model)
        .to_string();

    let mut blocks = Vec::new();
    if let Some(content) = body.get("content").and_then(Value::as_array) {
        for item in content {
            match item.get("type").and_then(Value::as_str).unwrap_or("text") {
                "text" => {
                    if let Some(text) = item.get("text").and_then(Value::as_str) {
                        blocks.push(CanonicalContentBlock::Text {
                            text: text.to_string(),
                        });
                    }
                }
                "thinking" => {
                    if let Some(thinking) = item.get("thinking").and_then(Value::as_str) {
                        blocks.push(CanonicalContentBlock::Thinking {
                            thinking: thinking.to_string(),
                            signature: item
                                .get("signature")
                                .and_then(Value::as_str)
                                .map(ToString::to_string),
                        });
                    }
                }
                "tool_use" => {
                    let tid = item
                        .get("id")
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                        .unwrap_or_else(|| format!("toolu_{}", Uuid::new_v4().simple()));
                    let name = item
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown_tool")
                        .to_string();
                    let input = item.get("input").cloned().unwrap_or_else(|| json!({}));
                    blocks.push(CanonicalContentBlock::ToolUse {
                        id: tid,
                        name,
                        input,
                    });
                }
                _ => {}
            }
        }
    }

    let stop_reason =
        CanonicalStopReason::from_anthropic(body.get("stop_reason").and_then(Value::as_str));
    let input_tokens = body
        .pointer("/usage/input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output_tokens = body
        .pointer("/usage/output_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);

    Ok(CanonicalResponse {
        id,
        model,
        blocks,
        stop_reason,
        usage: TokenUsage::new(input_tokens, output_tokens),
    })
}

/// Parses an OpenAI `/v1/chat/completions` JSON response.
pub fn parse_openai_chat_response(body: &Value, fallback_model: &str) -> Result<CanonicalResponse> {
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("chatcmpl_{}", Uuid::new_v4().simple()));
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or(fallback_model)
        .to_string();

    let choice = body
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .ok_or_else(|| HarnessError::Protocol("openai response missing `choices[0]`".into()))?;

    let message = choice.get("message").unwrap_or(&Value::Null);
    let mut blocks = Vec::new();
    if let Some(reasoning) = message
        .get("reasoning_content")
        .or_else(|| message.get("reasoning"))
        .and_then(Value::as_str)
    {
        if !reasoning.is_empty() {
            blocks.push(CanonicalContentBlock::Thinking {
                thinking: reasoning.to_string(),
                signature: None,
            });
        }
    }
    if let Some(content) = message.get("content") {
        let text = extract_text_content(content);
        if !text.is_empty() {
            blocks.push(CanonicalContentBlock::Text { text });
        }
    }
    if let Some(tool_calls) = message.get("tool_calls").and_then(Value::as_array) {
        for tc in tool_calls {
            let tid = tc
                .get("id")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("call_{}", Uuid::new_v4().simple()));
            let func = tc.get("function");
            let name = func
                .and_then(|f| f.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("unknown_tool")
                .to_string();
            let args_raw = func
                .and_then(|f| f.get("arguments"))
                .and_then(Value::as_str)
                .unwrap_or("{}");
            let input = serde_json::from_str::<Value>(args_raw)
                .unwrap_or_else(|_| json!({ "raw": args_raw }));
            blocks.push(CanonicalContentBlock::ToolUse {
                id: tid,
                name,
                input,
            });
        }
    }

    let stop_reason =
        CanonicalStopReason::from_openai(choice.get("finish_reason").and_then(Value::as_str));

    let input_tokens = body
        .pointer("/usage/prompt_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output_tokens = body
        .pointer("/usage/completion_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let total_tokens = body
        .pointer("/usage/total_tokens")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| input_tokens.saturating_add(output_tokens));

    Ok(CanonicalResponse {
        id,
        model,
        blocks,
        stop_reason,
        usage: TokenUsage {
            input_tokens,
            output_tokens,
            total_tokens,
        },
    })
}

/// Parses an OpenAI `/v1/responses` JSON response.
pub fn parse_openai_responses_response(
    body: &Value,
    fallback_model: &str,
) -> Result<CanonicalResponse> {
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("resp_{}", Uuid::new_v4().simple()));
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or(fallback_model)
        .to_string();

    let mut blocks = Vec::new();
    let mut has_tool_call = false;
    if let Some(outputs) = body.get("output").and_then(Value::as_array) {
        for item in outputs {
            match item.get("type").and_then(Value::as_str).unwrap_or_default() {
                "function_call" => {
                    has_tool_call = true;
                    let call_id = item
                        .get("call_id")
                        .or_else(|| item.get("id"))
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                        .unwrap_or_else(|| format!("fc_{}", Uuid::new_v4().simple()));
                    let name = item
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown_tool")
                        .to_string();
                    let args_raw = item
                        .get("arguments")
                        .and_then(Value::as_str)
                        .unwrap_or("{}");
                    let input = serde_json::from_str::<Value>(args_raw)
                        .unwrap_or_else(|_| json!({ "raw": args_raw }));
                    blocks.push(CanonicalContentBlock::ToolUse {
                        id: call_id,
                        name,
                        input,
                    });
                }
                "reasoning" => {
                    if let Some(summary) = item.get("summary").and_then(Value::as_array) {
                        for part in summary {
                            if let Some(text) = part.get("text").and_then(Value::as_str) {
                                if !text.is_empty() {
                                    blocks.push(CanonicalContentBlock::Thinking {
                                        thinking: text.to_string(),
                                        signature: None,
                                    });
                                }
                            }
                        }
                    }
                }
                _ => {
                    if let Some(content) = item.get("content").and_then(Value::as_array) {
                        for part in content {
                            if let Some(text) = part.get("text").and_then(Value::as_str) {
                                blocks.push(CanonicalContentBlock::Text {
                                    text: text.to_string(),
                                });
                            }
                        }
                    }
                }
            }
        }
    }
    if blocks.is_empty() {
        if let Some(output_text) = body.get("output_text").and_then(Value::as_str) {
            if !output_text.is_empty() {
                blocks.push(CanonicalContentBlock::Text {
                    text: output_text.to_string(),
                });
            }
        }
    }

    let input_tokens = body
        .pointer("/usage/input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output_tokens = body
        .pointer("/usage/output_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);

    Ok(CanonicalResponse {
        id,
        model,
        blocks,
        stop_reason: if has_tool_call {
            CanonicalStopReason::ToolUse
        } else {
            CanonicalStopReason::EndTurn
        },
        usage: TokenUsage::new(input_tokens, output_tokens),
    })
}

/// Parses a Gemini `generateContent` JSON response.
pub fn parse_gemini_response(body: &Value, fallback_model: &str) -> Result<CanonicalResponse> {
    let id = format!("gemini_{}", Uuid::new_v4().simple());
    let candidate = body
        .get("candidates")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .ok_or_else(|| HarnessError::Protocol("gemini response missing `candidates[0]`".into()))?;

    let mut blocks = Vec::new();
    let mut has_tool_call = false;
    if let Some(parts) = candidate.pointer("/content/parts").and_then(Value::as_array) {
        for part in parts {
            let is_thought = part.get("thought").and_then(Value::as_bool).unwrap_or(false);
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                if !text.is_empty() {
                    if is_thought {
                        blocks.push(CanonicalContentBlock::Thinking {
                            thinking: text.to_string(),
                            signature: None,
                        });
                    } else {
                        blocks.push(CanonicalContentBlock::Text {
                            text: text.to_string(),
                        });
                    }
                }
            }
            if let Some(fc) = part.get("functionCall") {
                has_tool_call = true;
                let name = fc
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown_tool")
                    .to_string();
                let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                blocks.push(CanonicalContentBlock::ToolUse {
                    id: format!("gcall_{}", Uuid::new_v4().simple()),
                    name,
                    input: args,
                });
            }
        }
    }

    let stop_reason = if has_tool_call {
        CanonicalStopReason::ToolUse
    } else {
        CanonicalStopReason::from_gemini(candidate.get("finishReason").and_then(Value::as_str))
    };
    let input_tokens = body
        .pointer("/usageMetadata/promptTokenCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output_tokens = body
        .pointer("/usageMetadata/candidatesTokenCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);

    Ok(CanonicalResponse {
        id,
        model: fallback_model.to_string(),
        blocks,
        stop_reason,
        usage: TokenUsage::new(input_tokens, output_tokens),
    })
}

/// Renders a [`CanonicalResponse`] into Anthropic `/v1/messages` JSON format.
pub fn render_anthropic_response(resp: &CanonicalResponse, client_model: Option<&str>) -> Value {
    let msg_id = if resp.id.starts_with("msg_") {
        resp.id.clone()
    } else {
        format!("msg_{}", resp.id)
    };
    let mut content = Vec::new();
    for block in &resp.blocks {
        match block {
            CanonicalContentBlock::Text { text } => {
                content.push(json!({ "type": "text", "text": text }));
            }
            CanonicalContentBlock::Thinking {
                thinking,
                signature,
            } => {
                let mut m = Map::new();
                m.insert("type".into(), json!("thinking"));
                m.insert("thinking".into(), json!(thinking));
                if let Some(sig) = signature {
                    m.insert("signature".into(), json!(sig));
                }
                content.push(Value::Object(m));
            }
            CanonicalContentBlock::ToolUse { id, name, input } => {
                content.push(json!({
                    "type": "tool_use",
                    "id": id,
                    "name": name,
                    "input": input
                }));
            }
            CanonicalContentBlock::ToolResult { .. } => {}
        }
    }
    if content.is_empty() {
        content.push(json!({ "type": "text", "text": "" }));
    }

    json!({
        "id": msg_id,
        "type": "message",
        "role": "assistant",
        "model": client_model.unwrap_or(&resp.model),
        "content": content,
        "stop_reason": resp.stop_reason.to_anthropic(),
        "stop_sequence": Value::Null,
        "usage": {
            "input_tokens": resp.usage.input_tokens,
            "output_tokens": resp.usage.output_tokens
        }
    })
}

/// Renders a [`CanonicalResponse`] into OpenAI `/v1/chat/completions` JSON format.
pub fn render_openai_chat_response(resp: &CanonicalResponse, client_model: Option<&str>) -> Value {
    let mut texts = Vec::new();
    let mut tool_calls = Vec::new();
    for block in &resp.blocks {
        match block {
            CanonicalContentBlock::Text { text } => texts.push(text.as_str()),
            CanonicalContentBlock::Thinking { .. } => {}
            CanonicalContentBlock::ToolUse { id, name, input } => {
                tool_calls.push(json!({
                    "id": id,
                    "type": "function",
                    "function": {
                        "name": name,
                        "arguments": serde_json::to_string(input).unwrap_or_else(|_| "{}".into())
                    }
                }));
            }
            CanonicalContentBlock::ToolResult { .. } => {}
        }
    }

    let mut message = Map::new();
    message.insert("role".into(), json!("assistant"));
    if texts.is_empty() && !tool_calls.is_empty() {
        message.insert("content".into(), Value::Null);
    } else {
        message.insert("content".into(), json!(texts.join("")));
    }
    if !tool_calls.is_empty() {
        message.insert("tool_calls".into(), Value::Array(tool_calls));
    }

    json!({
        "id": resp.id,
        "object": "chat.completion",
        "created": Utc::now().timestamp(),
        "model": client_model.unwrap_or(&resp.model),
        "choices": [{
            "index": 0,
            "message": Value::Object(message),
            "finish_reason": resp.stop_reason.to_openai()
        }],
        "usage": {
            "prompt_tokens": resp.usage.input_tokens,
            "completion_tokens": resp.usage.output_tokens,
            "total_tokens": resp.usage.total_tokens
        }
    })
}

// ============================================================================
// Streaming SSE Parser, Decoders & Encoders
// ============================================================================

/// Single parsed SSE frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    pub event: Option<String>,
    pub data: String,
}

/// Incremental UTF-8 SSE frame parser resilient to arbitrary chunk boundaries and CRLF/LF.
#[derive(Debug, Default)]
pub struct SseParser {
    buffer: String,
    current_event: Option<String>,
    current_data: Vec<String>,
}

impl SseParser {
    /// Feeds raw bytes/text chunk and returns any newly completed [`SseFrame`]s.
    pub fn push_str(&mut self, chunk: &str) -> Vec<SseFrame> {
        self.buffer.push_str(chunk);
        let mut frames = Vec::new();
        while let Some(newline_idx) = self.buffer.find('\n') {
            let mut line = self.buffer[..newline_idx].to_string();
            self.buffer.drain(..=newline_idx);
            if line.ends_with('\r') {
                line.pop();
            }
            if line.is_empty() {
                if let Some(frame) = self.flush_frame() {
                    frames.push(frame);
                }
                continue;
            }
            if line.starts_with(':') {
                continue;
            }
            if let Some(rest) = line.strip_prefix("event:") {
                self.current_event = Some(rest.trim().to_string());
            } else if let Some(rest) = line.strip_prefix("data:") {
                let data = rest.strip_prefix(' ').unwrap_or(rest);
                self.current_data.push(data.to_string());
            }
        }
        frames
    }

    /// Flushes any trailing buffered frame at EOF.
    pub fn finish(&mut self) -> Vec<SseFrame> {
        let mut frames = Vec::new();
        if !self.buffer.trim().is_empty() {
            let leftover = std::mem::take(&mut self.buffer);
            let line = leftover.trim_end_matches('\r');
            if let Some(rest) = line.strip_prefix("data:") {
                let data = rest.strip_prefix(' ').unwrap_or(rest);
                self.current_data.push(data.to_string());
            }
        }
        if let Some(frame) = self.flush_frame() {
            frames.push(frame);
        }
        frames
    }

    fn flush_frame(&mut self) -> Option<SseFrame> {
        if self.current_data.is_empty() && self.current_event.is_none() {
            return None;
        }
        let event = self.current_event.take();
        let data = std::mem::take(&mut self.current_data).join("\n");
        Some(SseFrame { event, data })
    }
}

/// Stateful upstream SSE decoder normalizing any supported [`WireProtocol`] into [`CanonicalStreamEvent`]s.
#[derive(Debug)]
pub struct UpstreamStreamDecoder {
    protocol: WireProtocol,
    fallback_model: String,
    started: bool,
    finished: bool,
    usage: TokenUsage,
    stop_reason: CanonicalStopReason,
    /// Tracks active tool calls by index (OpenAI tool_calls index or Anthropic content_block index).
    active_tools: BTreeMap<usize, (String, String)>,
}

impl UpstreamStreamDecoder {
    /// Creates a new decoder for the given upstream wire protocol.
    pub fn new(protocol: WireProtocol, fallback_model: impl Into<String>) -> Self {
        Self {
            protocol,
            fallback_model: fallback_model.into(),
            started: false,
            finished: false,
            usage: TokenUsage::default(),
            stop_reason: CanonicalStopReason::EndTurn,
            active_tools: BTreeMap::new(),
        }
    }

    /// Returns the accumulated token usage seen so far in the stream.
    pub fn usage(&self) -> TokenUsage {
        self.usage
    }

    /// Decodes a single upstream [`SseFrame`] into zero or more [`CanonicalStreamEvent`]s.
    pub fn decode_frame(&mut self, frame: &SseFrame) -> Vec<CanonicalStreamEvent> {
        if self.finished {
            return Vec::new();
        }
        let data = frame.data.trim();
        if data.is_empty() {
            return Vec::new();
        }
        if data == "[DONE]" {
            return self.emit_done();
        }

        let Ok(json) = serde_json::from_str::<Value>(data) else {
            return Vec::new();
        };

        match self.protocol {
            WireProtocol::OpenAiChat => self.decode_openai_chat(&json),
            WireProtocol::AnthropicMessages => {
                self.decode_anthropic(frame.event.as_deref(), &json)
            }
            WireProtocol::OpenAiResponses => {
                self.decode_openai_responses(frame.event.as_deref(), &json)
            }
            WireProtocol::GeminiGenerate => self.decode_gemini(&json),
        }
    }

    /// Emits a terminal `Done` event if the upstream closed cleanly without an explicit terminator.
    pub fn finish(&mut self) -> Vec<CanonicalStreamEvent> {
        if self.finished {
            Vec::new()
        } else {
            self.emit_done()
        }
    }

    fn emit_done(&mut self) -> Vec<CanonicalStreamEvent> {
        if self.finished {
            return Vec::new();
        }
        self.finished = true;
        let mut events = Vec::new();
        let open_indices: Vec<usize> = self.active_tools.keys().copied().collect();
        for idx in open_indices {
            events.push(CanonicalStreamEvent::ToolUseStop { index: idx });
        }
        self.active_tools.clear();
        events.push(CanonicalStreamEvent::Done {
            stop_reason: self.stop_reason.clone(),
            usage: self.usage,
        });
        events
    }

    fn decode_openai_chat(&mut self, json: &Value) -> Vec<CanonicalStreamEvent> {
        let mut events = Vec::new();

        if !self.started {
            self.started = true;
            let id = json
                .get("id")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("chatcmpl_{}", Uuid::new_v4().simple()));
            let model = json
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or(&self.fallback_model)
                .to_string();
            events.push(CanonicalStreamEvent::Start {
                id,
                model,
                input_tokens: 0,
            });
        }

        if let Some(usage_obj) = json.get("usage").filter(|u| !u.is_null()) {
            let input = usage_obj
                .get("prompt_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(self.usage.input_tokens);
            let output = usage_obj
                .get("completion_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(self.usage.output_tokens);
            let total = usage_obj
                .get("total_tokens")
                .and_then(Value::as_u64)
                .unwrap_or_else(|| input.saturating_add(output));
            self.usage = TokenUsage {
                input_tokens: input,
                output_tokens: output,
                total_tokens: total,
            };
        }

        if let Some(choice) = json
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
        {
            if let Some(delta) = choice.get("delta") {
                if let Some(reasoning) = delta
                    .get("reasoning_content")
                    .or_else(|| delta.get("reasoning"))
                    .and_then(Value::as_str)
                {
                    if !reasoning.is_empty() {
                        events.push(CanonicalStreamEvent::ThinkingDelta(reasoning.to_string()));
                    }
                }
                if let Some(content) = delta.get("content").and_then(Value::as_str) {
                    if !content.is_empty() {
                        events.push(CanonicalStreamEvent::TextDelta(content.to_string()));
                    }
                }
                if let Some(tool_calls) = delta.get("tool_calls").and_then(Value::as_array) {
                    for tc in tool_calls {
                        let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                        let incoming_id = tc.get("id").and_then(Value::as_str).filter(|s| !s.is_empty());
                        let incoming_name = tc
                            .pointer("/function/name")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty());
                        match self.active_tools.get_mut(&idx) {
                            None => {
                                let id = incoming_id
                                    .map(ToString::to_string)
                                    .unwrap_or_else(|| format!("call_{}", Uuid::new_v4().simple()));
                                let name = incoming_name.unwrap_or("").to_string();
                                self.active_tools.insert(idx, (id.clone(), name.clone()));
                                events.push(CanonicalStreamEvent::ToolUseStart {
                                    index: idx,
                                    id,
                                    name,
                                });
                            }
                            Some((existing_id, existing_name)) => {
                                let mut updated = false;
                                if existing_name.is_empty() {
                                    if let Some(n) = incoming_name {
                                        *existing_name = n.to_string();
                                        updated = true;
                                    }
                                }
                                if let Some(new_id) = incoming_id {
                                    if existing_id.starts_with("call_") && existing_id != new_id {
                                        *existing_id = new_id.to_string();
                                        updated = true;
                                    }
                                }
                                if updated {
                                    events.push(CanonicalStreamEvent::ToolUseStart {
                                        index: idx,
                                        id: existing_id.clone(),
                                        name: existing_name.clone(),
                                    });
                                }
                            }
                        }
                        if let Some(args) = tc
                            .pointer("/function/arguments")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            events.push(CanonicalStreamEvent::ToolUseInputDelta {
                                index: idx,
                                partial_json: args.to_string(),
                            });
                        }
                    }
                }
            }

            if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                self.stop_reason = CanonicalStopReason::from_openai(Some(reason));
            }
        }

        events
    }

    fn decode_anthropic(&mut self, event: Option<&str>, json: &Value) -> Vec<CanonicalStreamEvent> {
        let mut events = Vec::new();
        let kind = event
            .or_else(|| json.get("type").and_then(Value::as_str))
            .unwrap_or_default();

        match kind {
            "message_start" => {
                self.started = true;
                let msg = json.get("message").unwrap_or(&Value::Null);
                let id = msg
                    .get("id")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .unwrap_or_else(|| format!("msg_{}", Uuid::new_v4().simple()));
                let model = msg
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or(&self.fallback_model)
                    .to_string();
                let input_tokens = msg
                    .pointer("/usage/input_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                self.usage.input_tokens = input_tokens;
                self.usage.total_tokens = input_tokens.saturating_add(self.usage.output_tokens);
                events.push(CanonicalStreamEvent::Start {
                    id,
                    model,
                    input_tokens,
                });
            }
            "content_block_start" => {
                let idx = json.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if let Some(cb) = json.get("content_block") {
                    if cb.get("type").and_then(Value::as_str) == Some("tool_use") {
                        let id = cb
                            .get("id")
                            .and_then(Value::as_str)
                            .map(ToString::to_string)
                            .unwrap_or_else(|| format!("toolu_{}", Uuid::new_v4().simple()));
                        let name = cb
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown_tool")
                            .to_string();
                        self.active_tools.insert(idx, (id.clone(), name.clone()));
                        events.push(CanonicalStreamEvent::ToolUseStart {
                            index: idx,
                            id,
                            name,
                        });
                    }
                }
            }
            "content_block_delta" => {
                let idx = json.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if let Some(delta) = json.get("delta") {
                    match delta.get("type").and_then(Value::as_str).unwrap_or_default() {
                        "text_delta" => {
                            if let Some(text) = delta.get("text").and_then(Value::as_str) {
                                if !text.is_empty() {
                                    events.push(CanonicalStreamEvent::TextDelta(text.to_string()));
                                }
                            }
                        }
                        "thinking_delta" => {
                            if let Some(thinking) = delta.get("thinking").and_then(Value::as_str) {
                                if !thinking.is_empty() {
                                    events.push(CanonicalStreamEvent::ThinkingDelta(
                                        thinking.to_string(),
                                    ));
                                }
                            }
                        }
                        "input_json_delta" => {
                            if let Some(part) = delta.get("partial_json").and_then(Value::as_str) {
                                if !part.is_empty() {
                                    events.push(CanonicalStreamEvent::ToolUseInputDelta {
                                        index: idx,
                                        partial_json: part.to_string(),
                                    });
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "content_block_stop" => {
                let idx = json.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if self.active_tools.remove(&idx).is_some() {
                    events.push(CanonicalStreamEvent::ToolUseStop { index: idx });
                }
            }
            "message_delta" => {
                if let Some(reason) = json.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    self.stop_reason = CanonicalStopReason::from_anthropic(Some(reason));
                }
                if let Some(out_tokens) =
                    json.pointer("/usage/output_tokens").and_then(Value::as_u64)
                {
                    self.usage.output_tokens = out_tokens;
                    self.usage.total_tokens = self
                        .usage
                        .input_tokens
                        .saturating_add(self.usage.output_tokens);
                }
            }
            "message_stop" => {
                events.extend(self.emit_done());
            }
            _ => {}
        }

        events
    }

    fn decode_openai_responses(
        &mut self,
        event: Option<&str>,
        json: &Value,
    ) -> Vec<CanonicalStreamEvent> {
        let mut events = Vec::new();
        let kind = event
            .or_else(|| json.get("type").and_then(Value::as_str))
            .unwrap_or_default();

        if !self.started {
            self.started = true;
            let id = json
                .pointer("/response/id")
                .or_else(|| json.get("id"))
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("resp_{}", Uuid::new_v4().simple()));
            events.push(CanonicalStreamEvent::Start {
                id,
                model: self.fallback_model.clone(),
                input_tokens: 0,
            });
        }

        match kind {
            "response.output_text.delta" => {
                if let Some(delta) = json.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        events.push(CanonicalStreamEvent::TextDelta(delta.to_string()));
                    }
                }
            }
            "response.reasoning_summary_text.delta" => {
                if let Some(delta) = json.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        events.push(CanonicalStreamEvent::ThinkingDelta(delta.to_string()));
                    }
                }
            }
            "response.output_item.added" => {
                let idx = json
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                if let Some(item) = json.get("item") {
                    if item.get("type").and_then(Value::as_str) == Some("function_call") {
                        let id = item
                            .get("call_id")
                            .or_else(|| item.get("id"))
                            .and_then(Value::as_str)
                            .map(ToString::to_string)
                            .unwrap_or_else(|| format!("fc_{}", Uuid::new_v4().simple()));
                        let name = item
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown_tool")
                            .to_string();
                        self.active_tools.insert(idx, (id.clone(), name.clone()));
                        self.stop_reason = CanonicalStopReason::ToolUse;
                        events.push(CanonicalStreamEvent::ToolUseStart {
                            index: idx,
                            id,
                            name,
                        });
                    }
                }
            }
            "response.function_call_arguments.delta" => {
                let idx = json
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                if let Some(delta) = json.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        events.push(CanonicalStreamEvent::ToolUseInputDelta {
                            index: idx,
                            partial_json: delta.to_string(),
                        });
                    }
                }
            }
            "response.output_item.done" => {
                let idx = json
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                if let Some(item) = json.get("item") {
                    if item.get("type").and_then(Value::as_str) == Some("function_call") {
                        self.stop_reason = CanonicalStopReason::ToolUse;
                        if let Some(args) = item.get("arguments").and_then(Value::as_str) {
                            if !args.is_empty() && !self.active_tools.contains_key(&idx) {
                                let id = item
                                    .get("call_id")
                                    .or_else(|| item.get("id"))
                                    .and_then(Value::as_str)
                                    .map(ToString::to_string)
                                    .unwrap_or_else(|| format!("fc_{}", Uuid::new_v4().simple()));
                                let name = item
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("unknown_tool")
                                    .to_string();
                                events.push(CanonicalStreamEvent::ToolUseStart {
                                    index: idx,
                                    id,
                                    name,
                                });
                                events.push(CanonicalStreamEvent::ToolUseInputDelta {
                                    index: idx,
                                    partial_json: args.to_string(),
                                });
                            }
                        }
                        self.active_tools.remove(&idx);
                        events.push(CanonicalStreamEvent::ToolUseStop { index: idx });
                    }
                }
            }
            "response.completed" => {
                if let Some(in_tok) = json
                    .pointer("/response/usage/input_tokens")
                    .and_then(Value::as_u64)
                {
                    self.usage.input_tokens = in_tok;
                }
                if let Some(out_tok) = json
                    .pointer("/response/usage/output_tokens")
                    .and_then(Value::as_u64)
                {
                    self.usage.output_tokens = out_tok;
                }
                self.usage.total_tokens = self
                    .usage
                    .input_tokens
                    .saturating_add(self.usage.output_tokens);
                events.extend(self.emit_done());
            }
            _ => {}
        }
        events
    }

    fn decode_gemini(&mut self, json: &Value) -> Vec<CanonicalStreamEvent> {
        let mut events = Vec::new();
        if !self.started {
            self.started = true;
            events.push(CanonicalStreamEvent::Start {
                id: format!("gemini_{}", Uuid::new_v4().simple()),
                model: self.fallback_model.clone(),
                input_tokens: 0,
            });
        }
        if let Some(in_tok) = json
            .pointer("/usageMetadata/promptTokenCount")
            .and_then(Value::as_u64)
        {
            self.usage.input_tokens = in_tok;
        }
        if let Some(out_tok) = json
            .pointer("/usageMetadata/candidatesTokenCount")
            .and_then(Value::as_u64)
        {
            self.usage.output_tokens = out_tok;
        }
        self.usage.total_tokens = self
            .usage
            .input_tokens
            .saturating_add(self.usage.output_tokens);

        if let Some(candidate) = json
            .get("candidates")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
        {
            if let Some(parts) = candidate.pointer("/content/parts").and_then(Value::as_array) {
                for (pidx, part) in parts.iter().enumerate() {
                    let is_thought = part.get("thought").and_then(Value::as_bool).unwrap_or(false);
                    if let Some(text) = part.get("text").and_then(Value::as_str) {
                        if !text.is_empty() {
                            if is_thought {
                                events.push(CanonicalStreamEvent::ThinkingDelta(text.to_string()));
                            } else {
                                events.push(CanonicalStreamEvent::TextDelta(text.to_string()));
                            }
                        }
                    }
                    if let Some(fc) = part.get("functionCall") {
                        let name = fc
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown_tool")
                            .to_string();
                        let args_json = fc
                            .get("args")
                            .map(|a| serde_json::to_string(a).unwrap_or_else(|_| "{}".into()))
                            .unwrap_or_else(|| "{}".into());
                        let call_id = format!("gcall_{}", Uuid::new_v4().simple());
                        let idx = 1000 + pidx + self.active_tools.len();
                        self.stop_reason = CanonicalStopReason::ToolUse;
                        events.push(CanonicalStreamEvent::ToolUseStart {
                            index: idx,
                            id: call_id,
                            name,
                        });
                        events.push(CanonicalStreamEvent::ToolUseInputDelta {
                            index: idx,
                            partial_json: args_json,
                        });
                        events.push(CanonicalStreamEvent::ToolUseStop { index: idx });
                    }
                }
            }
            if let Some(reason) = candidate.get("finishReason").and_then(Value::as_str) {
                if self.stop_reason != CanonicalStopReason::ToolUse {
                    self.stop_reason = CanonicalStopReason::from_gemini(Some(reason));
                }
            }
        }
        events
    }
}

/// Encodes [`CanonicalStreamEvent`]s into Anthropic `/v1/messages` SSE frames.
#[derive(Debug)]
pub struct AnthropicStreamEncoder {
    message_id: String,
    client_model: String,
    started: bool,
    text_block_index: Option<usize>,
    next_block_index: usize,
    tool_block_map: BTreeMap<usize, usize>,
    finished: bool,
}

impl AnthropicStreamEncoder {
    /// Creates a new Anthropic SSE encoder.
    pub fn new(client_model: impl Into<String>) -> Self {
        Self {
            message_id: format!("msg_{}", Uuid::new_v4().simple()),
            client_model: client_model.into(),
            started: false,
            text_block_index: None,
            next_block_index: 0,
            tool_block_map: BTreeMap::new(),
            finished: false,
        }
    }

    /// Encodes one [`CanonicalStreamEvent`] into raw SSE bytes (empty string if nothing emitted).
    pub fn encode(&mut self, event: &CanonicalStreamEvent) -> String {
        if self.finished {
            return String::new();
        }
        let mut out = String::new();
        match event {
            CanonicalStreamEvent::Start {
                id,
                model: _,
                input_tokens,
            } => {
                if !self.started {
                    self.message_id = if id.starts_with("msg_") {
                        id.clone()
                    } else {
                        format!("msg_{id}")
                    };
                    self.emit_message_start(&mut out, *input_tokens);
                }
            }
            CanonicalStreamEvent::ThinkingDelta(_) => {
                // Thinking blocks are forwarded by the native agent UI; omitted from synthetic Anthropic SSE replay
                // because Anthropic requires cryptographic thinking signatures when re-emitted.
            }
            CanonicalStreamEvent::TextDelta(text) => {
                if !self.started {
                    self.emit_message_start(&mut out, 0);
                }
                let idx = match self.text_block_index {
                    Some(i) => i,
                    None => {
                        let i = self.next_block_index;
                        self.next_block_index += 1;
                        self.text_block_index = Some(i);
                        write_sse_event(
                            &mut out,
                            "content_block_start",
                            &json!({
                                "type": "content_block_start",
                                "index": i,
                                "content_block": { "type": "text", "text": "" }
                            }),
                        );
                        i
                    }
                };
                write_sse_event(
                    &mut out,
                    "content_block_delta",
                    &json!({
                        "type": "content_block_delta",
                        "index": idx,
                        "delta": { "type": "text_delta", "text": text }
                    }),
                );
            }
            CanonicalStreamEvent::ToolUseStart { index, id, name } => {
                if !self.started {
                    self.emit_message_start(&mut out, 0);
                }
                if let Some(text_idx) = self.text_block_index.take() {
                    write_sse_event(
                        &mut out,
                        "content_block_stop",
                        &json!({ "type": "content_block_stop", "index": text_idx }),
                    );
                }
                let block_idx = self.next_block_index;
                self.next_block_index += 1;
                self.tool_block_map.insert(*index, block_idx);
                write_sse_event(
                    &mut out,
                    "content_block_start",
                    &json!({
                        "type": "content_block_start",
                        "index": block_idx,
                        "content_block": {
                            "type": "tool_use",
                            "id": id,
                            "name": name,
                            "input": {}
                        }
                    }),
                );
            }
            CanonicalStreamEvent::ToolUseInputDelta {
                index,
                partial_json,
            } => {
                if let Some(&block_idx) = self.tool_block_map.get(index) {
                    write_sse_event(
                        &mut out,
                        "content_block_delta",
                        &json!({
                            "type": "content_block_delta",
                            "index": block_idx,
                            "delta": { "type": "input_json_delta", "partial_json": partial_json }
                        }),
                    );
                }
            }
            CanonicalStreamEvent::ToolUseStop { index } => {
                if let Some(block_idx) = self.tool_block_map.remove(index) {
                    write_sse_event(
                        &mut out,
                        "content_block_stop",
                        &json!({ "type": "content_block_stop", "index": block_idx }),
                    );
                }
            }
            CanonicalStreamEvent::Done { stop_reason, usage } => {
                if !self.started {
                    self.emit_message_start(&mut out, usage.input_tokens);
                }
                if let Some(text_idx) = self.text_block_index.take() {
                    write_sse_event(
                        &mut out,
                        "content_block_stop",
                        &json!({ "type": "content_block_stop", "index": text_idx }),
                    );
                }
                let dangling: Vec<usize> = self.tool_block_map.values().copied().collect();
                self.tool_block_map.clear();
                for block_idx in dangling {
                    write_sse_event(
                        &mut out,
                        "content_block_stop",
                        &json!({ "type": "content_block_stop", "index": block_idx }),
                    );
                }
                write_sse_event(
                    &mut out,
                    "message_delta",
                    &json!({
                        "type": "message_delta",
                        "delta": {
                            "stop_reason": stop_reason.to_anthropic(),
                            "stop_sequence": Value::Null
                        },
                        "usage": {
                            "output_tokens": usage.output_tokens
                        }
                    }),
                );
                write_sse_event(&mut out, "message_stop", &json!({ "type": "message_stop" }));
                self.finished = true;
            }
        }
        out
    }

    fn emit_message_start(&mut self, out: &mut String, input_tokens: u64) {
        self.started = true;
        write_sse_event(
            out,
            "message_start",
            &json!({
                "type": "message_start",
                "message": {
                    "id": self.message_id,
                    "type": "message",
                    "role": "assistant",
                    "content": [],
                    "model": self.client_model,
                    "stop_reason": Value::Null,
                    "stop_sequence": Value::Null,
                    "usage": {
                        "input_tokens": input_tokens,
                        "output_tokens": 0
                    }
                }
            }),
        );
    }
}

/// Encodes [`CanonicalStreamEvent`]s into OpenAI `/v1/chat/completions` SSE frames.
#[derive(Debug)]
pub struct OpenAiStreamEncoder {
    chunk_id: String,
    client_model: String,
    created: i64,
    sent_role: bool,
    finished: bool,
    tool_index_map: BTreeMap<usize, usize>,
    next_tool_index: usize,
}

impl OpenAiStreamEncoder {
    /// Creates a new OpenAI Chat Completions SSE encoder.
    pub fn new(client_model: impl Into<String>) -> Self {
        Self {
            chunk_id: format!("chatcmpl_{}", Uuid::new_v4().simple()),
            client_model: client_model.into(),
            created: Utc::now().timestamp(),
            sent_role: false,
            finished: false,
            tool_index_map: BTreeMap::new(),
            next_tool_index: 0,
        }
    }

    /// Encodes one [`CanonicalStreamEvent`] into raw OpenAI SSE lines.
    pub fn encode(&mut self, event: &CanonicalStreamEvent) -> String {
        if self.finished {
            return String::new();
        }
        let mut out = String::new();
        match event {
            CanonicalStreamEvent::Start { id, .. } => {
                if !id.is_empty() {
                    self.chunk_id = id.clone();
                }
                if !self.sent_role {
                    self.sent_role = true;
                    self.push_chunk(&mut out, json!({ "role": "assistant" }), None, None);
                }
            }
            CanonicalStreamEvent::ThinkingDelta(thinking) => {
                if !self.sent_role {
                    self.sent_role = true;
                    self.push_chunk(
                        &mut out,
                        json!({ "role": "assistant", "reasoning_content": thinking }),
                        None,
                        None,
                    );
                } else {
                    self.push_chunk(&mut out, json!({ "reasoning_content": thinking }), None, None);
                }
            }
            CanonicalStreamEvent::TextDelta(text) => {
                if !self.sent_role {
                    self.sent_role = true;
                    self.push_chunk(
                        &mut out,
                        json!({ "role": "assistant", "content": text }),
                        None,
                        None,
                    );
                } else {
                    self.push_chunk(&mut out, json!({ "content": text }), None, None);
                }
            }
            CanonicalStreamEvent::ToolUseStart { index, id, name } => {
                let oa_idx = self.next_tool_index;
                self.next_tool_index += 1;
                self.tool_index_map.insert(*index, oa_idx);
                let mut delta = json!({
                    "tool_calls": [{
                        "index": oa_idx,
                        "id": id,
                        "type": "function",
                        "function": { "name": name, "arguments": "" }
                    }]
                });
                if !self.sent_role {
                    self.sent_role = true;
                    delta["role"] = json!("assistant");
                }
                self.push_chunk(&mut out, delta, None, None);
            }
            CanonicalStreamEvent::ToolUseInputDelta {
                index,
                partial_json,
            } => {
                if let Some(&oa_idx) = self.tool_index_map.get(index) {
                    self.push_chunk(
                        &mut out,
                        json!({
                            "tool_calls": [{
                                "index": oa_idx,
                                "function": { "arguments": partial_json }
                            }]
                        }),
                        None,
                        None,
                    );
                }
            }
            CanonicalStreamEvent::ToolUseStop { .. } => {}
            CanonicalStreamEvent::Done { stop_reason, usage } => {
                let usage_val = if usage.total_tokens > 0
                    || usage.input_tokens > 0
                    || usage.output_tokens > 0
                {
                    Some(json!({
                        "prompt_tokens": usage.input_tokens,
                        "completion_tokens": usage.output_tokens,
                        "total_tokens": usage.total_tokens
                    }))
                } else {
                    None
                };
                self.push_chunk(
                    &mut out,
                    json!({}),
                    Some(&stop_reason.to_openai()),
                    usage_val,
                );
                out.push_str("data: [DONE]\n\n");
                self.finished = true;
            }
        }
        out
    }

    fn push_chunk(
        &self,
        out: &mut String,
        delta: Value,
        finish_reason: Option<&str>,
        usage: Option<Value>,
    ) {
        let mut chunk = json!({
            "id": self.chunk_id,
            "object": "chat.completion.chunk",
            "created": self.created,
            "model": self.client_model,
            "choices": [{
                "index": 0,
                "delta": delta,
                "finish_reason": finish_reason
            }]
        });
        if let Some(u) = usage {
            chunk["usage"] = u;
        }
        out.push_str("data: ");
        out.push_str(&chunk.to_string());
        out.push_str("\n\n");
    }
}

fn write_sse_event(out: &mut String, event: &str, data: &Value) {
    out.push_str("event: ");
    out.push_str(event);
    out.push('\n');
    out.push_str("data: ");
    out.push_str(&data.to_string());
    out.push_str("\n\n");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translates_anthropic_request_with_tools_to_openai_chat() {
        let anthropic_req = json!({
            "model": "claude-sonnet-4",
            "max_tokens": 512,
            "system": [{ "type": "text", "text": "Be concise." }],
            "messages": [
                { "role": "user", "content": "Check main.rs" },
                {
                    "role": "assistant",
                    "content": [
                        { "type": "text", "text": "Reading file..." },
                        { "type": "tool_use", "id": "toolu_1", "name": "read_file", "input": { "path": "src/main.rs" } }
                    ]
                },
                {
                    "role": "user",
                    "content": [
                        { "type": "tool_result", "tool_use_id": "toolu_1", "content": "fn main() {}" }
                    ]
                }
            ],
            "tools": [{
                "name": "read_file",
                "description": "Reads a file",
                "input_schema": { "type": "object", "properties": { "path": { "type": "string" } } }
            }]
        });

        let canonical = parse_anthropic_request(&anthropic_req).expect("parse anthropic");
        assert_eq!(canonical.system.as_deref(), Some("Be concise."));
        assert_eq!(canonical.tools.len(), 1);

        let openai_req = build_openai_chat_request(&canonical, "gpt-4o");
        assert_eq!(openai_req["model"], "gpt-4o");
        assert_eq!(openai_req["messages"][0]["role"], "system");
        assert_eq!(openai_req["messages"][2]["tool_calls"][0]["id"], "toolu_1");
        assert_eq!(openai_req["messages"][3]["role"], "tool");
        assert_eq!(openai_req["messages"][3]["tool_call_id"], "toolu_1");
        assert_eq!(openai_req["tools"][0]["function"]["name"], "read_file");
    }

    #[test]
    fn translates_openai_sse_stream_to_anthropic_sse_stream() {
        let raw_sse = concat!(
            "data: {\"id\":\"chatcmpl-1\",\"model\":\"gpt-4o\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"Hel\"},\"finish_reason\":null}]}\n\n",
            "data: {\"id\":\"chatcmpl-1\",\"model\":\"gpt-4o\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"lo!\"},\"finish_reason\":null}]}\n\n",
            "data: {\"id\":\"chatcmpl-1\",\"model\":\"gpt-4o\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":3,\"total_tokens\":13}}\n\n",
            "data: [DONE]\n\n"
        );

        let mut parser = SseParser::default();
        let mut decoder = UpstreamStreamDecoder::new(WireProtocol::OpenAiChat, "gpt-4o");
        let mut encoder = AnthropicStreamEncoder::new("claude-sonnet-4");

        let mut rendered = String::new();
        // Feed in small irregular slices to verify chunk-boundary resilience.
        for chunk in raw_sse.as_bytes().chunks(19) {
            let text = std::str::from_utf8(chunk).expect("ascii test");
            for frame in parser.push_str(text) {
                for ev in decoder.decode_frame(&frame) {
                    rendered.push_str(&encoder.encode(&ev));
                }
            }
        }
        for frame in parser.finish() {
            for ev in decoder.decode_frame(&frame) {
                rendered.push_str(&encoder.encode(&ev));
            }
        }

        assert!(rendered.contains("event: message_start"));
        assert!(rendered.contains("event: content_block_start"));
        assert!(rendered.contains("\"text\":\"Hel\""));
        assert!(rendered.contains("\"text\":\"lo!\""));
        assert!(rendered.contains("event: message_delta"));
        assert!(rendered.contains("\"stop_reason\":\"end_turn\""));
        assert!(rendered.contains("event: message_stop"));
        assert_eq!(decoder.usage(), TokenUsage::new(10, 3));
    }

    #[test]
    fn translates_anthropic_sse_stream_to_openai_sse_stream() {
        let raw_sse = concat!(
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_42\",\"model\":\"claude-sonnet-4\",\"usage\":{\"input_tokens\":15,\"output_tokens\":0}}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Done\"}}\n\n",
            "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":2}}\n\n",
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
        );

        let mut parser = SseParser::default();
        let mut decoder = UpstreamStreamDecoder::new(WireProtocol::AnthropicMessages, "claude");
        let mut encoder = OpenAiStreamEncoder::new("gpt-alias");

        let mut rendered = String::new();
        for frame in parser.push_str(raw_sse) {
            for ev in decoder.decode_frame(&frame) {
                rendered.push_str(&encoder.encode(&ev));
            }
        }

        assert!(rendered.contains("\"object\":\"chat.completion.chunk\""));
        assert!(rendered.contains("\"content\":\"Done\""));
        assert!(rendered.contains("\"finish_reason\":\"stop\""));
        assert!(rendered.contains("data: [DONE]"));
        assert_eq!(decoder.usage(), TokenUsage::new(15, 2));
    }

    #[test]
    fn merges_parallel_openai_tool_results_into_single_anthropic_user_turn() {
        let openai_req = json!({
            "model": "claude-sonnet-4",
            "messages": [
                { "role": "user", "content": "Read two files" },
                {
                    "role": "assistant",
                    "content": null,
                    "tool_calls": [
                        { "id": "call_1", "type": "function", "function": { "name": "read", "arguments": "{\"path\":\"a.rs\"}" } },
                        { "id": "call_2", "type": "function", "function": { "name": "read", "arguments": "{\"path\":\"b.rs\"}" } }
                    ]
                },
                { "role": "tool", "tool_call_id": "call_1", "content": "content a" },
                { "role": "tool", "tool_call_id": "call_2", "content": "content b" }
            ]
        });

        let canonical = parse_openai_chat_request(&openai_req).expect("parse openai");
        let anthropic_req = build_anthropic_request(&canonical, "claude-sonnet-4");
        let msgs = anthropic_req["messages"].as_array().expect("messages array");
        // Strictly alternating: user -> assistant -> merged user(2 tool_results)
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[2]["role"], "user");
        let blocks = msgs[2]["content"].as_array().expect("merged content blocks");
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["type"], "tool_result");
        assert_eq!(blocks[0]["tool_use_id"], "call_1");
        assert_eq!(blocks[1]["tool_use_id"], "call_2");
    }

    #[test]
    fn openai_responses_tool_calling_and_streaming_roundtrip() {
        let req = CanonicalRequest {
            model: "gpt-4.1".into(),
            system: Some("You are a coder.".into()),
            messages: vec![
                CanonicalMessage::text(CanonicalRole::User, "Read README"),
                CanonicalMessage {
                    role: CanonicalRole::Assistant,
                    blocks: vec![CanonicalContentBlock::ToolUse {
                        id: "fc_1".into(),
                        name: "read".into(),
                        input: json!({ "file_path": "README.md" }),
                    }],
                },
                CanonicalMessage {
                    role: CanonicalRole::Tool,
                    blocks: vec![CanonicalContentBlock::ToolResult {
                        tool_use_id: "fc_1".into(),
                        content: "# RiffWave".into(),
                        is_error: false,
                    }],
                },
            ],
            tools: vec![CanonicalTool {
                name: "read".into(),
                description: Some("Read file".into()),
                input_schema: json!({ "type": "object", "properties": { "file_path": { "type": "string" } } }),
            }],
            max_tokens: Some(1024),
            temperature: None,
            top_p: None,
            stop_sequences: Vec::new(),
            stream: true,
        };

        let body = build_openai_responses_request(&req, "gpt-4.1");
        assert_eq!(body["tools"][0]["type"], "function");
        assert_eq!(body["tools"][0]["name"], "read");
        assert_eq!(body["input"][1]["type"], "function_call");
        assert_eq!(body["input"][1]["call_id"], "fc_1");
        assert_eq!(body["input"][2]["type"], "function_call_output");
        assert_eq!(body["input"][2]["output"], "# RiffWave");

        let resp_json = json!({
            "id": "resp_1",
            "model": "gpt-4.1",
            "output": [
                { "type": "reasoning", "summary": [{ "text": "Need to inspect Cargo.toml" }] },
                { "type": "function_call", "call_id": "fc_2", "name": "read", "arguments": "{\"file_path\":\"Cargo.toml\"}" }
            ],
            "usage": { "input_tokens": 50, "output_tokens": 12 }
        });
        let parsed = parse_openai_responses_response(&resp_json, "gpt-4.1").unwrap();
        assert_eq!(parsed.stop_reason, CanonicalStopReason::ToolUse);
        assert_eq!(parsed.combined_thinking(), "Need to inspect Cargo.toml");
        assert!(parsed.blocks.iter().any(|b| matches!(b, CanonicalContentBlock::ToolUse { id, name, .. } if id == "fc_2" && name == "read")));
    }

    #[test]
    fn gemini_function_declarations_and_streaming_roundtrip() {
        let req = CanonicalRequest {
            model: "gemini-2.5-pro".into(),
            system: Some("Sys".into()),
            messages: vec![
                CanonicalMessage::text(CanonicalRole::User, "List files"),
                CanonicalMessage {
                    role: CanonicalRole::Assistant,
                    blocks: vec![CanonicalContentBlock::ToolUse {
                        id: "g_1".into(),
                        name: "list_dir".into(),
                        input: json!({ "path": "." }),
                    }],
                },
                CanonicalMessage {
                    role: CanonicalRole::Tool,
                    blocks: vec![CanonicalContentBlock::ToolResult {
                        tool_use_id: "g_1".into(),
                        content: "src/\nCargo.toml".into(),
                        is_error: false,
                    }],
                },
            ],
            tools: vec![CanonicalTool {
                name: "list_dir".into(),
                description: Some("List directory".into()),
                input_schema: json!({
                    "$schema": "https://json-schema.org/draft/2020-12/schema",
                    "type": "object",
                    "additionalProperties": false,
                    "properties": { "path": { "type": "string", "default": "." } }
                }),
            }],
            max_tokens: Some(512),
            temperature: None,
            top_p: None,
            stop_sequences: Vec::new(),
            stream: false,
        };

        let body = build_gemini_request(&req, "gemini-2.5-pro");
        let decl = &body["tools"][0]["functionDeclarations"][0];
        assert_eq!(decl["name"], "list_dir");
        assert!(decl["parameters"].get("$schema").is_none());
        assert!(decl["parameters"].get("additionalProperties").is_none());
        assert_eq!(body["contents"][1]["parts"][0]["functionCall"]["name"], "list_dir");
        assert_eq!(body["contents"][2]["parts"][0]["functionResponse"]["name"], "list_dir");

        let resp_json = json!({
            "candidates": [{
                "content": {
                    "parts": [
                        { "text": "Thinking about repo", "thought": true },
                        { "functionCall": { "name": "read", "args": { "file_path": "src/main.rs" } } }
                    ]
                },
                "finishReason": "STOP"
            }],
            "usageMetadata": { "promptTokenCount": 30, "candidatesTokenCount": 10 }
        });
        let parsed = parse_gemini_response(&resp_json, "gemini-2.5-pro").unwrap();
        assert_eq!(parsed.stop_reason, CanonicalStopReason::ToolUse);
        assert_eq!(parsed.combined_thinking(), "Thinking about repo");
    }

    #[test]
    fn deepseek_reasoning_content_and_split_tool_name_streaming() {
        let raw_sse = concat!(
            "data: {\"id\":\"ds-1\",\"model\":\"deepseek-reasoner\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"reasoning_content\":\"Step 1\"},\"finish_reason\":null}]}\n\n",
            "data: {\"id\":\"ds-1\",\"model\":\"deepseek-reasoner\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_abc\",\"function\":{\"name\":\"\",\"arguments\":\"{\\\"file_\"}}]},\"finish_reason\":null}]}\n\n",
            "data: {\"id\":\"ds-1\",\"model\":\"deepseek-reasoner\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"name\":\"read\",\"arguments\":\"path\\\":\\\"a.rs\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
            "data: [DONE]\n\n"
        );
        let mut parser = SseParser::default();
        let mut decoder = UpstreamStreamDecoder::new(WireProtocol::OpenAiChat, "deepseek-reasoner");
        let mut got_thinking = String::new();
        let mut last_name = String::new();
        for frame in parser.push_str(raw_sse) {
            for ev in decoder.decode_frame(&frame) {
                match ev {
                    CanonicalStreamEvent::ThinkingDelta(t) => got_thinking.push_str(&t),
                    CanonicalStreamEvent::ToolUseStart { name, .. } => {
                        if !name.is_empty() {
                            last_name = name;
                        }
                    }
                    _ => {}
                }
            }
        }
        assert_eq!(got_thinking, "Step 1");
        assert_eq!(last_name, "read");

        // Anthropic thinking_delta
        let ant_sse = "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Let me check\"}}\n\n";
        let mut p2 = SseParser::default();
        let mut d2 = UpstreamStreamDecoder::new(WireProtocol::AnthropicMessages, "claude");
        let mut ant_think = String::new();
        for f in p2.push_str(ant_sse) {
            for ev in d2.decode_frame(&f) {
                if let CanonicalStreamEvent::ThinkingDelta(t) = ev {
                    ant_think.push_str(&t);
                }
            }
        }
        assert_eq!(ant_think, "Let me check");

        // Ensure OpenAI outbound attaches reasoning_content when assistant carries tool_calls
        let req = CanonicalRequest {
            model: "deepseek-reasoner".into(),
            system: None,
            messages: vec![CanonicalMessage {
                role: CanonicalRole::Assistant,
                blocks: vec![
                    CanonicalContentBlock::Thinking {
                        thinking: "Reasoned".into(),
                        signature: None,
                    },
                    CanonicalContentBlock::ToolUse {
                        id: "c1".into(),
                        name: "read".into(),
                        input: json!({}),
                    },
                ],
            }],
            tools: Vec::new(),
            max_tokens: None,
            temperature: None,
            top_p: None,
            stop_sequences: Vec::new(),
            stream: false,
        };
        let oa = build_openai_chat_request(&req, "deepseek-reasoner");
        assert_eq!(oa["messages"][0]["reasoning_content"], "Reasoned");
    }
}
