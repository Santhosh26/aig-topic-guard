# Manage a Topic Guard tenant's policy with Terraform, using the generic REST provider.
# The policy document is the same JSON that `GET /api/tenants/:id/policy` exports and the
# admin UI imports. Applying it is atomic and creates a new policy version (with audit entry).
#
#   terraform init
#   terraform apply -var guard_url=https://topic-guard.example.com -var tenant=acme-chat \
#                   -var admin_key=$TOPIC_GUARD_ADMIN_KEY
#
# Not validated in CI (Terraform is not part of this repo's toolchain); treat it as a template.

terraform {
  required_providers {
    restapi = {
      source  = "Mastercard/restapi"
      version = "~> 1.20"
    }
  }
}

variable "guard_url" {
  type = string
}

variable "tenant" {
  type = string
}

variable "admin_key" {
  type      = string
  sensitive = true
}

provider "restapi" {
  uri                  = var.guard_url
  write_returns_object = true
  headers = {
    Authorization  = "Bearer ${var.admin_key}"
    "Content-Type" = "application/json"
  }
}

locals {
  policy_path = "/api/tenants/${var.tenant}/policy"
}

resource "restapi_object" "policy" {
  path           = local.policy_path
  create_path    = local.policy_path
  read_path      = local.policy_path
  update_path    = local.policy_path
  destroy_path   = local.policy_path
  create_method  = "PUT"
  update_method  = "PUT"
  # Removing the resource leaves the tenant's policy in place (there is no DELETE on /policy).
  destroy_method = "GET"
  object_id      = var.tenant
  id_attribute   = "tenantId"

  data = file("${path.module}/../policy/acme-chat.json")

  # Server-managed fields that change on every apply.
  ignore_changes_to = ["version", "exportedAt", "format", "tenantId"]
}

output "policy_version" {
  value = jsondecode(restapi_object.policy.api_response).version
}
