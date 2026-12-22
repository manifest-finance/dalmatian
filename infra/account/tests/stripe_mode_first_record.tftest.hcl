# The first apply after the Stripe mode record (modules/stripe-mode) was added, with staging's
# sandbox objects already in state. The record must be created as test whether staging is on or
# off in that change: switched off, its objects are still in state until the teardown applies, so a
# flip to live in the same change, alone or with the switch-off, stops. Otherwise the sandbox
# objects would be refreshed, and on a switch-off destroyed, with the live key.
#   cd infra/account && tofu init -backend=false && tofu test

run "first_record_with_a_flip_to_live_stops" {
  command = plan

  module {
    source = "./modules/stripe-mode"
  }

  variables {
    environments  = ["staging"]
    enabled       = ["staging"]
    modes         = { staging = "live" }
    initial_modes = { staging = "test" }
  }

  expect_failures = [terraform_data.recorded]
}

# A first plan with staging switched off and flipped to live in the change that first
# creates the record. Its sandbox objects are still in state.
run "first_record_with_a_switch_off_and_a_flip_to_live_stops" {
  command = plan

  module {
    source = "./modules/stripe-mode"
  }

  variables {
    environments  = ["staging"]
    enabled       = []
    modes         = { staging = "live" }
    initial_modes = { staging = "test" }
  }

  expect_failures = [terraform_data.recorded]
}

run "first_record_without_a_flip_is_test" {
  command = plan

  module {
    source = "./modules/stripe-mode"
  }

  variables {
    environments  = ["staging"]
    enabled       = ["staging"]
    modes         = { staging = "test" }
    initial_modes = { staging = "test" }
  }

  assert {
    condition     = output.recorded == { staging = "test" }
    error_message = "staging's existing objects are recorded as test mode"
  }
}

run "first_record_with_a_switch_off_in_test_mode_is_test" {
  command = plan

  module {
    source = "./modules/stripe-mode"
  }

  variables {
    environments  = ["staging"]
    enabled       = []
    modes         = { staging = "test" }
    initial_modes = { staging = "test" }
  }

  assert {
    condition     = output.recorded == { staging = "test" }
    error_message = "switched off, staging's objects awaiting teardown are still recorded as test mode"
  }
}
