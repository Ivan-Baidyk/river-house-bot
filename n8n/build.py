import json, os, uuid

BASE = os.path.dirname(os.path.abspath(__file__))
CODE = os.path.join(BASE, "code")
OUT = os.path.join(BASE, "workflows")
os.makedirs(OUT, exist_ok=True)

def read_code(name):
    with open(os.path.join(CODE, name), encoding="utf-8") as f:
        return f.read()

def workflow(name, nodes, connections, timezone="Europe/Moscow"):
    return {
        "name": name,
        "nodes": nodes,
        "connections": connections,
        "active": False,
        "settings": {"executionOrder": "v1", "timezone": timezone},
        "versionId": str(uuid.uuid4()),
        "meta": {"templateCredsSetupCompleted": True},
        "tags": [],
    }

def webhook_node(name, path, pos):
    return {
        "parameters": {
            "httpMethod": "POST",
            "path": path,
            "responseMode": "onReceived",
            "options": {},
        },
        "id": str(uuid.uuid4()),
        "name": name,
        "type": "n8n-nodes-base.webhook",
        "typeVersion": 2,
        "position": pos,
        "webhookId": str(uuid.uuid4()),
    }

def code_node(name, code, pos):
    return {
        "parameters": {"jsCode": code},
        "id": str(uuid.uuid4()),
        "name": name,
        "type": "n8n-nodes-base.code",
        "typeVersion": 2,
        "position": pos,
    }

def schedule_node(name, pos):
    return {
        "parameters": {
            "rule": {
                "interval": [
                    {"field": "days", "daysInterval": 1, "triggerAtHour": 9, "triggerAtMinute": 0}
                ]
            }
        },
        "id": str(uuid.uuid4()),
        "name": name,
        "type": "n8n-nodes-base.scheduleTrigger",
        "typeVersion": 1.2,
        "position": pos,
    }

def two_node_workflow(file_name, wf_name, trigger, code_name, code):
    conn = {trigger["name"]: {"main": [[{"node": code_name, "type": "main", "index": 0}]]}}
    nodes = [trigger, code_node(code_name, code, [280, 0])]
    wf = workflow(wf_name, nodes, conn)
    with open(os.path.join(OUT, file_name), "w", encoding="utf-8") as f:
        json.dump(wf, f, ensure_ascii=False, indent=2)
    return wf

# 1. Bot events -> amoCRM
two_node_workflow(
    "01-bot-to-amo-fixation.json",
    "River House — MAX bot -> amoCRM (fixation)",
    webhook_node("Webhook: bot fixation.decided", "riverhouse-amo-sync", [0, 0]),
    "amoCRM sync",
    read_code("amo-sync.js"),
)

# 2. amoCRM decision -> bot
two_node_workflow(
    "02-amo-to-bot-decision.json",
    "River House — amoCRM -> MAX bot (manual review decision)",
    webhook_node("Webhook: amoCRM lead status", "riverhouse-amo-decision", [0, 0]),
    "amoCRM decision -> bot",
    read_code("amo-decision.js"),
)

# 3. Daily reminders / expiry
trigger = schedule_node("Schedule: daily 09:00 MSK", [0, 0])
conn = {trigger["name"]: {"main": [[{"node": "amoCRM reminders", "type": "main", "index": 0}]]}}
wf = workflow(
    "River House — amoCRM -> MAX bot (fixation reminders)",
    [trigger, code_node("amoCRM reminders", read_code("amo-reminders.js"), [280, 0])],
    conn,
)
with open(os.path.join(OUT, "03-fixation-reminders.json"), "w", encoding="utf-8") as f:
    json.dump(wf, f, ensure_ascii=False, indent=2)

print("written:", os.listdir(OUT))
