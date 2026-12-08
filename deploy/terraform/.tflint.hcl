# tflint --recursive --config "$(pwd)/.tflint.hcl" from deploy/terraform.
# Add the aws, azurerm and google rulesets when your network allows fetching them.
config {
  call_module_type = "local"
}

plugin "terraform" {
  enabled = true
  preset  = "all"
}
