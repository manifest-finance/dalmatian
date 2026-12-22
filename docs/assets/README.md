# Assets

| File                     | Used by                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| `dalmatian-icon-512.png` | The Stripe product image on Checkout and the customer portal (`infra/account/stripe.tf`) |

`dalmatian-icon-512.png` is the Dalmatian mark, rendered at 512x512 from
[usedalmatian.com/favicon.svg](https://usedalmatian.com/favicon.svg):

```bash
rsvg-convert -w 512 -h 512 favicon.svg -o docs/assets/dalmatian-icon-512.png
```

To replace it, overwrite this file with a PNG or JPEG under 512 KB (Stripe's limit for a `business_logo`
upload) and run the `infra/account` apply: the image's hash changes, so the plan replaces the
Stripe file and its link and updates each product's `images` in place.

OpenTofu uploads it from this path because Stripe needs a public image URL; the upload's file link (`files.stripe.com/links/...`) is that URL.
