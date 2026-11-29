# Wholesale2Amazon Pro

USA-focused wholesale-to-Amazon research dashboard for Frontier Co-op catalog data and Amazon Seller Central product/fee data.

## MVP
- Import Frontier product CSV files.
- Match products with ASIN/UPC supplied in the data.
- Calculate per-unit profit, ROI, margin and a transparent opportunity score from entered costs and fees.
- Flag selling prices below an entered MAP price.
- Filter, sort and export research results.
- Does not place orders, create listings or change prices.

## Run
`npm start` then open http://localhost:10000.

## CSV columns
`sku,title,brand,upc,wholesale_price,case_pack,map_price,weight_lb,asin,selling_price,referral_fee,fba_fee,inbound_shipping,prep_cost,other_cost`

## Integrations to configure
Amazon SP-API requires seller authorization (OAuth/LWA), app credentials and marketplace permissions. Frontier wholesale pricing is account-gated; use an approved export/import or obtain written/technical approval before automated access. Keep credentials server-side in encrypted secrets; never put passwords in browser code or CSV files.

Frontier terms note wholesale prices exclude taxes/shipping and can change; online resellers must review MAP and online reseller agreements. Confirm brand-level resale eligibility, MAP, Amazon restrictions, invoice/authenticity requirements and landed costs before buying inventory.
