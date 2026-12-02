//! Bounded stdio MCP transport. The launch binds ownership, not tool arguments.
use super::{jobs, proposals, storage::Store};
use serde_json::{Value, json};
use std::io::{BufRead, Write};

pub fn run(id: &str) -> Result<(), &'static str> {
    if id == "workspace" {
        let cwd = std::env::current_dir().map_err(|_| "agent_unsafe_storage")?;
        let job = cwd
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("agent_invalid_id")?;
        super::storage::check_id(job)?;
        {
            let store = Store::open()?;
            if cwd != store.path().join(job) {
                return Err("agent_unsafe_storage");
            }
        }
        return run(job);
    }
    super::storage::check_id(id)?;
    // The calendar tool is offered only to a turn that carries the owner's
    // calendar; the rest of the time it does not exist.
    let calendar = Store::open()?
        .read_json(id, "context.json", jobs::INPUT_LIMIT)?
        .is_some_and(|context| super::calendar::present(&context));
    serve(
        std::io::stdin().lock(),
        std::io::stdout().lock(),
        calendar,
        |tool, arguments, _meta| {
            let draft = if tool == DRAFT_TOOL {
                Some(proposals::validate(arguments)?)
            } else {
                None
            };
            let store = Store::open()?;
            let job = jobs::refresh(&store, id)?;
            if job["state"] != "running"
                || job["kind"] == "events"
                || store.read_json(id, "cancel.json", 64)?.is_some()
            {
                return Err("agent_proposal_inactive");
            }
            let content = match draft {
                Some(content) => content,
                None => {
                    let context = store
                        .read_json(id, "context.json", jobs::INPUT_LIMIT)?
                        .ok_or("agent_context_missing")?;
                    super::calendar::propose(arguments, &context)?
                }
            };
            let mut proposals = store
                .read_json(id, "proposals.json", proposals::MAX_BYTES)?
                .unwrap_or_else(|| json!([]));
            let list = proposals.as_array_mut().ok_or("agent_invalid_proposal")?;
            if list.len() >= proposals::MAX_PROPOSALS {
                return Err("agent_proposal_limit");
            }
            let proposal_id = format!("{id}-{}", list.len());
            let display = jobs::saved_display(&store, id)?;
            let after_turn = display["transcript"].as_array().map_or(0, Vec::len);
            let mut record = json!({"id":proposal_id,"jobId":id,"accountId":job["accountId"],
                "afterTurn":after_turn,"draftKey":job["draftKey"],"messageId":job["messageId"]});
            for (key, value) in content.as_object().ok_or("agent_invalid_proposal")? {
                record[key] = value.clone();
            }
            list.push(record);
            if serde_json::to_vec(&proposals)
                .map_err(|_| "agent_invalid_proposal")?
                .len()
                > proposals::MAX_BYTES
            {
                return Err("agent_proposal_limit");
            }
            store.write_json(id, "proposals.json", &proposals)?;
            Ok(proposal_id)
        },
    )
}

const DRAFT_TOOL: &str = "propose_draft";
const CALENDAR_TOOL: &str = "propose_calendar_change";

fn serve(
    mut input: impl BufRead,
    mut output: impl Write,
    calendar: bool,
    mut accept: impl FnMut(&str, &Value, &Value) -> Result<String, &'static str>,
) -> Result<(), &'static str> {
    let mut initialized = false;
    let mut processed = 0;
    // Same request IDs are replay-safe for this connection; bound memory too.
    let mut replies: Vec<(Value, Value)> = Vec::new();
    loop {
        let mut line = Vec::new();
        let size = std::io::Read::take(&mut input, 128 * 1024 + 1)
            .read_until(b'\n', &mut line)
            .map_err(|_| "agent_mcp_io")?;
        if size == 0 {
            return Ok(());
        }
        if size > 128 * 1024 || line.last() != Some(&b'\n') {
            return Err("agent_mcp_limit");
        }
        processed += 1;
        if processed > 256 {
            return Err("agent_mcp_limit");
        }
        let request: Value = serde_json::from_slice(&line).map_err(|_| "agent_mcp_invalid")?;
        if request["jsonrpc"] != "2.0" {
            return Err("agent_mcp_invalid");
        }
        let Some(id) = request.get("id") else {
            continue;
        };
        if !(id.is_number() || id.as_str().is_some_and(|s| s.len() <= 128)) {
            return Err("agent_mcp_invalid");
        }
        let response = if let Some((_, response)) = replies.iter().find(|(known, _)| known == id) {
            response.clone()
        } else {
            let result = match request["method"].as_str().unwrap_or("") {
                "initialize" => {
                    initialized = true;
                    Ok(
                        json!({"protocolVersion":"2024-11-05","capabilities":{"tools":{}},
                        "serverInfo":{"name":"omamail","version":env!("CARGO_PKG_VERSION")}}),
                    )
                }
                "ping" => Ok(json!({})),
                "tools/list" if initialized => Ok(if calendar {
                    json!({"tools":[proposals::tool(), super::calendar::tool()]})
                } else {
                    json!({"tools":[proposals::tool()]})
                }),
                "resources/list" if initialized => Ok(json!({"resources":[]})),
                "resources/templates/list" if initialized => Ok(json!({"resourceTemplates":[]})),
                "tools/call" if initialized && request["params"]["name"] == DRAFT_TOOL => {
                    let args = &request["params"]["arguments"];
                    match proposals::validate(args)
                        .and_then(|_| accept(DRAFT_TOOL, args, &request["params"]["_meta"]))
                    {
                        Ok(proposal) => Ok(
                            json!({"content":[{"type":"text","text":format!("Proposal {proposal} recorded for review. No mail was edited or sent.")}]}),
                        ),
                        Err(reason) => Ok(
                            json!({"isError":true,"content":[{"type":"text","text":format!("Proposal refused ({reason}). Check subject/body and whether this turn is still active.")}]}),
                        ),
                    }
                }
                "tools/call"
                    if initialized && calendar && request["params"]["name"] == CALENDAR_TOOL =>
                {
                    let args = &request["params"]["arguments"];
                    match accept(CALENDAR_TOOL, args, &request["params"]["_meta"]) {
                        Ok(proposal) => Ok(
                            json!({"content":[{"type":"text","text":format!("Calendar proposal {proposal} recorded for the owner to review. The calendar was not changed.")}]}),
                        ),
                        Err(reason) => Ok(
                            json!({"isError":true,"content":[{"type":"text","text":format!("Calendar proposal refused ({reason}). Check the event and calendar refs, the times and the fields, and whether this turn is still active.")}]}),
                        ),
                    }
                }
                _ => Err(json!({"code":-32601,"message":"Unsupported MCP method or tool"})),
            };
            let response = match result {
                Ok(value) => json!({"jsonrpc":"2.0","id":id,"result":value}),
                Err(error) => json!({"jsonrpc":"2.0","id":id,"error":error}),
            };
            replies.push((id.clone(), response.clone()));
            response
        };
        serde_json::to_writer(&mut output, &response).map_err(|_| "agent_mcp_io")?;
        output
            .write_all(b"\n")
            .and_then(|_| output.flush())
            .map_err(|_| "agent_mcp_io")?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_and_replayed_calls_cannot_create_extra_proposals() {
        let request = |id, method, params| {
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}).to_string() + "\n"
        };
        let valid = request(
            3,
            "tools/call",
            json!({"name":"propose_draft","arguments":{"subject":"Hello","body":"Text"}}),
        );
        let wire = request(1, "initialize", json!({}))
            + &request(
                2,
                "tools/call",
                json!({"name":"propose_draft","arguments":{"subject":"Hello\nBcc: injected","body":"Text"}}),
            )
            + &valid
            + &valid
            + &request(4, "tools/call", json!({"name":"send_email","arguments":{}}));
        let mut effects = 0;
        let mut output = Vec::new();
        serve(wire.as_bytes(), &mut output, false, |_, _, _| {
            effects += 1;
            Ok("synthetic-1".into())
        })
        .unwrap();
        assert_eq!(effects, 1);
        let responses: Vec<Value> = String::from_utf8(output)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(responses[1]["result"]["isError"], true);
        assert_eq!(responses[2], responses[3]);
        assert!(responses[4].get("error").is_some());
    }

    #[test]
    fn oversized_input_is_refused_before_any_effect() {
        let initialize = json!({"jsonrpc":"2.0","id":1,"method":"initialize"}).to_string() + "\n";
        let request = json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"propose_draft","arguments":{"subject":"Hello","body":"Text"}},"padding":""}).to_string();
        for size in [128 * 1024, 128 * 1024 + 1] {
            let mut value: Value = serde_json::from_str(&request).unwrap();
            value["padding"] = json!("x".repeat(size - request.len() - 1));
            let frame = value.to_string() + "\n";
            assert_eq!(frame.len(), size);
            let wire = initialize.clone() + &frame;
            let mut effects = 0;
            let result = serve(wire.as_bytes(), Vec::new(), false, |_, _, _| {
                effects += 1;
                Ok("synthetic-1".into())
            });
            if size == 128 * 1024 {
                assert_eq!(result, Ok(()));
                assert_eq!(
                    effects, 1,
                    "the same valid proposal reaches the observer at the limit"
                );
            } else {
                assert_eq!(result, Err("agent_mcp_limit"));
                assert_eq!(effects, 0);
            }
        }
    }

    #[test]
    fn the_calendar_tool_exists_only_for_a_turn_that_carries_the_calendar() {
        let request = |id, method, params| {
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}).to_string() + "\n"
        };
        let wire = request(1, "initialize", json!({}))
            + &request(2, "tools/list", json!({}))
            + &request(
                3,
                "tools/call",
                json!({"name":"propose_calendar_change","arguments":{"action":"delete","event":"e1"}}),
            );
        for calendar in [false, true] {
            let mut tools = Vec::new();
            let mut output = Vec::new();
            serve(wire.as_bytes(), &mut output, calendar, |tool, _, _| {
                tools.push(tool.to_owned());
                Ok("synthetic-0".into())
            })
            .unwrap();
            let responses: Vec<Value> = String::from_utf8(output)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            let listed: Vec<&str> = responses[1]["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| tool["name"].as_str().unwrap())
                .collect();
            if calendar {
                assert_eq!(listed, ["propose_draft", "propose_calendar_change"]);
                assert_eq!(tools, ["propose_calendar_change"]);
                assert!(responses[2]["result"]["isError"].is_null());
            } else {
                assert_eq!(listed, ["propose_draft"]);
                assert!(tools.is_empty(), "no effect without the calendar");
                assert!(responses[2].get("error").is_some());
            }
        }
    }
}
