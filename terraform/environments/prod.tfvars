# The server real customers' calls reach. Keep its state in an encrypted remote backend. See README.md.
# Settings that aren't secret. The SSH key, the addresses that may reach SSH and the OpenAI project id go in
# terraform.tfvars, which is gitignored. Use it with: terraform plan -var-file=environments/prod.tfvars

environment = "prod"

app_name = "lobbystack"
location = "polandcentral"
vm_size  = "Standard_B2ls_v2"

# The carrier's SIP server addresses. Zadarma's servers sit in 185.45.152.0/22. Narrow it once you know which
# addresses the calls come from. Empty leaves the server closed to every carrier.
carrier_ips = ["185.45.152.0/22"]

# The web app on its own VM: the marketing site on the apex domain, with www redirecting to it, and the dashboard on app.
# Off until production's host is decided, so a prod apply for a SIP change creates no web VM. Once it's on, create the
# records that the app_dns_records output lists at the registrar.
deploy_app         = false
marketing_domain   = "lobbystack.com"
app_domain         = "app.lobbystack.com"
app_repository_ref = "main"
