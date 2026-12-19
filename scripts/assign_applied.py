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

with open(BACKUPS / "applied_contributors_full.json") as f:
    data = json.load(f)["applied"]

accensa_list = [a for a in data if "accensa" in a["repo"]]
guage_list = [a for a in data if "guage" in a["repo"]]

print("Loaded applied contributors:")
print(f"  Accensa: {len(accensa_list)}")
print(f"  Guage:   {len(guage_list)}")

# PHASE 1: Accensa using wagmiiii
print("\n==========================================")
print("PHASE 1: Assigning Accensa issues using wagmiiii")
print("==========================================")
wagmi_token = gh_auth_token("wagmiiii")

accensa_results = []
for a in accensa_list:
    user = a["actual_author"] or a["booked_username"]
    repo = a["repo"]
    issues = a["reserved_issues"]
    print(f"\n[Accensa] Contributor: @{user}")
    
    # Ensure collaborator invite/status
    c_code, _, c_err = gh_api(["-X", "PUT", f"repos/{repo}/collaborators/{user}", "-f", "permission=triage"], wagmi_token)
    if c_code != 0:
        print(f"  Notice on collaborator PUT: {c_err.strip()[:80]}")
        
    for issue_num in issues:
        code, out, err = gh_api(["-X", "POST", f"repos/{repo}/issues/{issue_num}/assignees", "-f", f"assignees[]={user}"], wagmi_token)
        if code == 0:
            print(f"  [OK] #{issue_num} assigned to @{user}")
            accensa_results.append({"repo": repo, "issue": issue_num, "user": user, "status": "assigned"})
        else:
            print(f"  [FAIL] #{issue_num} assignment failed: {err.strip()[:80]}")
            accensa_results.append({"repo": repo, "issue": issue_num, "user": user, "status": "failed", "error": err.strip()})
        time.sleep(0.3)

# Save Accensa results
with open(BACKUPS / "assignment_accensa_results.json", "w") as f:
    json.dump(accensa_results, f, indent=2)

print("\nAccensa assignments complete!")

# PHASE 2: Guage using bolabeatz
print("\n==========================================")
print("PHASE 2: Switching to bolabeatz & Assigning Guage issues")
print("==========================================")
bola_token = gh_auth_token("bolabeatz")

guage_results = []
for g in guage_list:
    user = g["actual_author"] or g["booked_username"]
    repo = g["repo"]
    issues = g["reserved_issues"]
    print(f"\n[Guage] Contributor: @{user}")
    
    # Ensure collaborator invite/status
    c_code, _, c_err = gh_api(["-X", "PUT", f"repos/{repo}/collaborators/{user}", "-f", "permission=triage"], bola_token)
    if c_code != 0:
        print(f"  Notice on collaborator PUT: {c_err.strip()[:80]}")
        
    for issue_num in issues:
        code, out, err = gh_api(["-X", "POST", f"repos/{repo}/issues/{issue_num}/assignees", "-f", f"assignees[]={user}"], bola_token)
        if code == 0:
            print(f"  [OK] #{issue_num} assigned to @{user}")
            guage_results.append({"repo": repo, "issue": issue_num, "user": user, "status": "assigned"})
        else:
            print(f"  [FAIL] #{issue_num} assignment failed: {err.strip()[:80]}")
            guage_results.append({"repo": repo, "issue": issue_num, "user": user, "status": "failed", "error": err.strip()})
        time.sleep(0.3)

# Save Guage results
with open(BACKUPS / "assignment_guage_results.json", "w") as f:
    json.dump(guage_results, f, indent=2)

print("\nGuage assignments complete!")
print("\nSummary:")
print(f"  Accensa total assigned: {len([r for r in accensa_results if r['status'] == 'assigned'])} / {len(accensa_results)}")
print(f"  Guage total assigned:   {len([r for r in guage_results if r['status'] == 'assigned'])} / {len(guage_results)}")
