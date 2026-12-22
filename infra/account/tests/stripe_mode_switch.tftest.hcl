# The Stripe mode guard (modules/stripe-mode, stripe.tf) against real prior state. Each run applies on top of
# the state the run before it left, so these sequences are the administrator's applies in order.
# The module holds only terraform_data, so applying it needs no AWS or Stripe access.
#   cd infra/account && tofu init -backend=false && tofu test

variables {
  environments  = ["staging"]
  initial_modes = { staging = "test" }
}

run "staging_on_in_test_mode" {
  module {
    source = "./modules/stripe-mode"
  }

  variables {
    enabled = ["staging"]
    modes   = { staging = "test" }
  }

  assert {
    condition     = output.recorded == { staging = "test" }
    error_message = "staging's objects are recorded as test mode"
  }
}

run "flip_to_live_while_on_stops" {
  command = plan

  module {
    source = "./modules/stripe-mode"
  }

  variables {
    enabled = ["staging"]
    modes   = { staging = "live" }
  }

  expect_failures = [terraform_data.recorded]
}

# Removing staging and flipping its mode in one change. The test objects are
# still in state and would be refreshed and destroyed with the live key.
run "switch_off_and_flip_to_live_in_one_change_stops" {
  command = plan

  module {
    source = "./modules/stripe-mode"
  }

  variables {
    enabled = []
    modes   = { staging = "live" }
  }

  expect_failures = [terraform_data.recorded]
}

# Switching off in the recorded mode goes ahead, and the record outlives the teardown.
run "staging_off_in_test_mode" {
  module {
    source = "./modules/stripe-mode"
  }

  variables {
    enabled = []
    modes   = { staging = "test" }
  }

  assert {
    condition     = output.recorded == { staging = "test" }
    error_message = "the record stays test after the teardown apply, until it is replaced on purpose"
  }
}

# Off, but the record has not been replaced: still refused.
run "flip_to_live_while_off_without_replacing_the_record_stops" {
  command = plan

  module {
    source = "./modules/stripe-mode"
  }

  variables {
    enabled = []
    modes   = { staging = "live" }
  }

  expect_failures = [terraform_data.recorded]
}

# Replacing the record alone does not record the new mode: without staging in transitions it is
# created again as test, and the flip is still refused.
run "replace_the_record_without_a_transition_stops" {
  command = plan

  module {
    source = "./modules/stripe-mode"
  }

  variables {
    enabled = []
    modes   = { staging = "live" }
  }

  plan_options {
    replace = [terraform_data.recorded["staging"]]
  }

  expect_failures = [terraform_data.recorded]
}

# A transition is only for an environment that is off.
run "transition_while_on_stops" {
  command = plan

  module {
    source = "./modules/stripe-mode"
  }

  variables {
    enabled     = ["staging"]
    modes       = { staging = "test" }
    transitions = ["staging"]
  }

  expect_failures = [terraform_data.recorded]
}

# The deliberate step after the teardown is verified (docs/self-hosting.md): list staging in transitions
# and replace the record while it is off, so it records the new mode.
run "replace_the_record_while_off" {
  module {
    source = "./modules/stripe-mode"
  }

  variables {
    enabled     = []
    modes       = { staging = "live" }
    transitions = ["staging"]
  }

  plan_options {
    replace = [terraform_data.recorded["staging"]]
  }

  assert {
    condition     = output.recorded == { staging = "live" }
    error_message = "replaced while staging is off, the record takes the new mode"
  }
}

# Switching on with staging still in transitions is refused: that change takes it out.
run "switch_on_with_the_transition_still_listed_stops" {
  command = plan

  module {
    source = "./modules/stripe-mode"
  }

  variables {
    enabled     = ["staging"]
    modes       = { staging = "live" }
    transitions = ["staging"]
  }

  expect_failures = [terraform_data.recorded]
}

run "staging_on_in_live_mode" {
  module {
    source = "./modules/stripe-mode"
  }

  variables {
    enabled = ["staging"]
    modes   = { staging = "live" }
  }

  assert {
    condition     = output.recorded == { staging = "live" }
    error_message = "staging's live objects are recorded as live"
  }
}

# The reverse cutover has the same hole: switching off and flipping back to test in one change.
run "switch_off_and_flip_back_to_test_in_one_change_stops" {
  command = plan

  module {
    source = "./modules/stripe-mode"
  }

  variables {
    enabled = []
    modes   = { staging = "test" }
  }

  expect_failures = [terraform_data.recorded]
}

run "flip_back_to_test_while_on_stops" {
  command = plan

  module {
    source = "./modules/stripe-mode"
  }

  variables {
    enabled = ["staging"]
    modes   = { staging = "test" }
  }

  expect_failures = [terraform_data.recorded]
}
