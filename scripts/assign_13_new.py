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

with open(BACKUPS / "new_unassigned_applied.json") as f:
    new_unassigned = json.load(f)

accensa_new = [x for x in new_unassigned if "accensa" in x["repo"]]
guage_new = [x for x in new_unassigned if "guage" in x["repo"]]

print(f"Assigning {len(accensa_new)} Accensa contributors using wagmiiii...")
print(f"Assigning {len(guage_new)} Guage contributors using bolabeatz...")

accensa_results = []
# PHASE 1: Accensa using wagmiiii
for a in accensa_new:
    user = a["actual_author"] or a["booked_username"]
    repo = a["repo"]
    issues = a["reserved_issues"]
    print(f"\n[Accensa] Assigning @{user} to issues {issues}...")
    
    # 1. Ensure registered as collaborator
    gh_api(["-X", "PUT", f"repos/{repo}/collaborators/{user}", "-f", "permission=triage"], wagmi_token)
    
    # 2. Assign issues
    for num in issues:
        code, out, err = gh_api(["-X", "POST", f"repos/{repo}/issues/{num}/assignees", "-f", f"assignees[]={user}"], wagmi_token)
        if code == 0:
            print(f"  [OK] #{num} assigned to @{user}")
            accensa_results.append({"repo": repo, "issue": num, "user": user, "status": "assigned"})
        else:
            print(f"  [FAIL] #{num} assignment error: {err.strip()[:80]}")
            accensa_results.append({"repo": repo, "issue": num, "user": user, "status": "failed", "error": err.strip()})
        time.sleep(0.3)

# Withdraw any invites from Accensa
inv_code, inv_out, _ = gh_api(["repos/accensa/x402-facilitator-stellar/invitations"], wagmi_token)
try:
    for inv in json.loads(inv_out):
        gh_api(["-X", "DELETE", f"repos/accensa/x402-facilitator-stellar/invitations/{inv['id']}"], wagmi_token)
        print(f"  [WITHDRAWN INVITE] Accensa Inv #{inv['id']} for @{inv.get('invitee', {}).get('login')}")
except Exception:
    pass

# PHASE 2: Guage using bolabeatz
guage_results = []
for g in guage_new:
    user = g["actual_author"] or g["booked_username"]
    repo = g["repo"]
    issues = g["reserved_issues"]
    print(f"\n[Guage] Assigning @{user} to issues {issues}...")
    
    # 1. Ensure registered as collaborator
    gh_api(["-X", "PUT", f"repos/{repo}/collaborators/{user}", "-f", "permission=triage"], bola_token)
    
    # 2. Assign issues
    for num in issues:
        code, out, err = gh_api(["-X", "POST", f"repos/{repo}/issues/{num}/assignees", "-f", f"assignees[]={user}"], bola_token)
        if code == 0:
            print(f"  [OK] #{num} assigned to @{user}")
            guage_results.append({"repo": repo, "issue": num, "user": user, "status": "assigned"})
        else:
            print(f"  [FAIL] #{num} assignment error: {err.strip()[:80]}")
            guage_results.append({"repo": repo, "issue": num, "user": user, "status": "failed", "error": err.strip()})
        time.sleep(0.3)

# Withdraw any invites from Guage
inv_code, inv_out, _ = gh_api(["repos/posture-sec/guage/invitations"], bola_token)
try:
    for inv in json.loads(inv_out):
        gh_api(["-X", "DELETE", f"repos/posture-sec/guage/invitations/{inv['id']}"], bola_token)
        print(f"  [WITHDRAWN INVITE] Guage Inv #{inv['id']} for @{inv.get('invitee', {}).get('login')}")
except Exception:
    pass

print("\nVerifying 0 pending invitations...")
for r, tok in [("accensa/x402-facilitator-stellar", wagmi_token), ("posture-sec/guage", bola_token)]:
    _, out, _ = gh_api([f"repos/{r}/invitations", "--jq", "length"], tok)
    print(f"  {r}: {out.strip()} pending invitations remaining.")

with open(BACKUPS / "assignment_13_new_results.json", "w") as f:
    json.dump({
        "accensa": accensa_results,
        "guage": guage_results
    }, f, indent=2)

print("\nAssignments and invite withdrawals complete!")
