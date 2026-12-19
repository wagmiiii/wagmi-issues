import json, os, subprocess, time
from pathlib import Path

BACKUPS = Path(__file__).resolve().parent.parent / "backups"

def gh_api(args, token):
    env = os.environ.copy()
    env["GH_TOKEN"] = token
    p = subprocess.run(["gh", "api", *args], capture_output=True, text=True, env=env)
    return p.returncode, p.stdout, p.stderr

def gh_auth_token(user):
    p = subprocess.run(["gh", "auth", "token", "--user", user], capture_output=True, text=True, check=True)
    return p.stdout.strip()

wagmi_token = gh_auth_token("wagmiiii")
bola_token = gh_auth_token("bolabeatz")

repos_config = [
    {"repo": "accensa/x402-facilitator-stellar", "token": wagmi_token},
    {"repo": "posture-sec/guage", "token": bola_token},
    {"repo": "Tollcraft/soroban-cost-linter", "token": wagmi_token}
]

withdrawn = []

for item in repos_config:
    repo = item["repo"]
    token = item["token"]
    print(f"\nChecking pending invitations for {repo}...")
    
    code, stdout, stderr = gh_api([f"repos/{repo}/invitations"], token)
    if code != 0:
        print(f"  Error fetching invitations for {repo}: {stderr.strip()}")
        continue
        
    try:
        invites = json.loads(stdout)
    except Exception:
        invites = []
        
    print(f"  Found {len(invites)} pending invitation(s) in {repo}.")
    
    for inv in invites:
        inv_id = inv["id"]
        invitee = inv.get("invitee", {}).get("login", "unknown")
        d_code, _, d_err = gh_api(["-X", "DELETE", f"repos/{repo}/invitations/{inv_id}"], token)
        if d_code == 0:
            print(f"    [WITHDRAWN] Inv #{inv_id} for @{invitee}")
            withdrawn.append({"repo": repo, "id": inv_id, "user": invitee, "status": "withdrawn"})
        else:
            print(f"    [FAIL] Failed to withdraw Inv #{inv_id} for @{invitee}: {d_err.strip()}")
            withdrawn.append({"repo": repo, "id": inv_id, "user": invitee, "status": "failed", "error": d_err.strip()})
        time.sleep(0.2)

print("\nVerifying 0 pending invitations remain...")
for item in repos_config:
    repo = item["repo"]
    token = item["token"]
    _, out, _ = gh_api([f"repos/{repo}/invitations", "--jq", "length"], token)
    print(f"  {repo}: {out.strip()} pending invitations remaining.")

with open(BACKUPS / "withdrawn_invitations.json", "w") as f:
    json.dump(withdrawn, f, indent=2)

print("\nAll withdrawals complete!")
