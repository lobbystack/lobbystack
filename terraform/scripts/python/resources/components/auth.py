import json
import os
import subprocess

from .config import GUID, subscription_for, subscription_variable
from .ui import BOLD, DIM, GREEN, RED, RESET, banner, confirm, pause


def _az(args: list[str]) -> tuple[int, str]:
    # On Windows the Azure CLI is az.cmd, which needs a shell to start.
    result = subprocess.run(
        ["az", *args], capture_output=True, text=True, shell=(os.name == "nt"), check=False
    )
    return result.returncode, result.stdout


def _account(subscription_id: str = "") -> dict | None:
    """The signed-in account, for one subscription when an id is given, otherwise the CLI's selected one."""
    args = ["account", "show", "--output", "json"]
    if subscription_id:
        args += ["--subscription", subscription_id]
    code, out = _az(args)
    if code != 0:
        return None
    try:
        return json.loads(out)
    except ValueError:
        return None


def ensure_azure_login(environment: str) -> bool:
    """Check that the Azure CLI can reach the environment's subscription, and show which one it is.

    Terraform builds everything in the subscription AZURE_SUBSCRIPTION_ID_<ENVIRONMENT> names: dev in NPD, prod in
    PRD. Nothing asks about it here. A missing id, one that isn't a subscription id, or a subscription the CLI can't
    reach stops the run.
    """
    banner()
    print(f"  {BOLD}[ Login ]{RESET} Checking the Azure CLI session...")

    subscription_id = subscription_for(environment)
    if not GUID.match(subscription_id):
        print(f"  {RED}Set {subscription_variable(environment)} to the {environment} subscription's id first.{RESET}")
        print(f"  {DIM}`az account list --query \"[].[name,id]\" -o tsv` lists them.{RESET}")
        pause()
        return False

    account = _account(subscription_id)
    if account is None:
        print(f"  {RED}The Azure CLI can't see {'subscription ' + subscription_id if subscription_id else 'a subscription'}.{RESET}")
        if not confirm("Run `az login` now?"):
            pause()
            return False
        if subprocess.run(["az", "login", "--output", "none"], shell=(os.name == "nt"), check=False).returncode != 0:
            print(f"  {RED}az login failed.{RESET}")
            pause()
            return False
        account = _account(subscription_id)
        if account is None:
            print(f"  {RED}Still can't see it. Sign in with an account that has access to this subscription.{RESET}")
            pause()
            return False

    print(f"  {DIM}Subscription : {account.get('name', '')}{RESET}")
    print(f"  {DIM}Id           : {account.get('id', '')}{RESET}")
    print(f"  {DIM}Signed in as : {account.get('user', {}).get('name', '')}{RESET}")
    print(f"  {GREEN}Authenticated.{RESET}")
    return True
