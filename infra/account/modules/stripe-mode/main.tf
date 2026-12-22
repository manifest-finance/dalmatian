# The Stripe mode each environment's Stripe objects in state were created in (stripe.tf). Test and
# live are separate Stripe accounts, so an object made in one does not exist in the other: a plan
# whose stripe_modes entry differs from this record would point the environment's provider at an
# account its objects are not in, to refresh, update or destroy them.
#
# The record is kept for every environment in the account, not only those in stripe_environments,
# so it still holds while an environment is being switched off: removing it from
# stripe_environments and flipping its mode in the same change is refused like any other flip,
# because that teardown would refresh and destroy the old mode's objects with the new mode's key.
# The root also builds the provider's key from this record, so a refused plan never configures
# the provider with the other mode's key.
#
# input is ignored after creation, so the record keeps the mode it was created with. Created, it
# records initial_modes, never modes, whether the environment is on or off: initial_modes is the
# mode of any objects already in state (an environment applied before this record existed was
# test), and an environment switched off in the same change can still
# have those objects in state, waiting for the teardown. So the first apply cannot record a flip
# made in the same change, with or without a switch-off.
#
# The record takes modes instead only for an environment in transitions, which an administrator
# sets on purpose and which takes effect only when the record is created or replaced.
# To switch modes, list the environment in transitions and
# replace the record once the teardown apply has succeeded and the state holds none of the
# environment's Stripe objects. transitions may name only environments that are off,
# so the change that switches the environment on again must take it out.
#
# Replacing it with the environment in transitions is the one way past the guard, so it is done
# only once the teardown is verified, and its plan must show that replacement and nothing else: a
# replacement planned in the same change as the teardown can record the new mode over objects of
# the old one.

variable "environments" {
  description = "Every environment in the account (var.environments' keys)."
  type        = set(string)
}

variable "enabled" {
  description = "The environments in stripe_environments."
  type        = set(string)
}

variable "modes" {
  description = "Per environment, its Stripe mode now (stripe_modes, with its defaults applied)."
  type        = map(string)

  validation {
    condition     = alltrue([for mode in values(var.modes) : contains(["test", "live"], mode)])
    error_message = "modes values must be \"test\" or \"live\"."
  }
}

variable "initial_modes" {
  description = "Per environment, the mode recorded when the record is created: stripe_modes' default (test, or live for prod)."
  type        = map(string)
}

variable "transitions" {
  description = "Environments whose record, when replaced, takes modes instead of initial_modes: the deliberate step after a verified teardown (docs/self-hosting.md). Only environments that are off."
  type        = set(string)
  default     = []
}

resource "terraform_data" "recorded" {
  for_each = var.environments

  input = contains(var.transitions, each.key) ? var.modes[each.key] : var.initial_modes[each.key]

  lifecycle {
    ignore_changes = [input]

    precondition {
      condition     = !(contains(var.transitions, each.key) && contains(var.enabled, each.key))
      error_message = "${each.key} is in stripe_mode_transitions and stripe_environments at once. A transition replaces the record only while the environment is off: take ${each.key} out of stripe_mode_transitions in the change that switches it on (docs/self-hosting.md)."
    }

    postcondition {
      condition     = self.input == var.modes[each.key]
      error_message = "${each.key}'s Stripe objects are recorded as ${self.input} mode, but stripe_modes now says ${var.modes[each.key]}. Switch the environment off in ${self.input} mode first, with stripe_modes unchanged, then list it in stripe_mode_transitions and replace this record while it is off (docs/self-hosting.md)."
    }
  }
}

output "recorded" {
  description = "Per environment, the mode its Stripe objects in state were created in."
  value       = { for env, r in terraform_data.recorded : env => r.input }
}
