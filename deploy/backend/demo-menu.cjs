// Run on the Food API host inside the existing API container. No deploy or restart.
// sudo docker exec -i food-backend-api-1 node --input-type=commonjs - KIOSK-01 --apply < demo-menu.cjs
// Without --apply the transaction only inspects the target and catalog.
const { PrismaClient } = require("@prisma/client");
const db = new PrismaClient();
const [target, flag, ...extra] = process.argv.slice(2);
const apply = flag === "--apply";
const menu = [
  {
    "group": "Burgers",
    "name": "BiteCraft Signature Beast",
    "description": "Double house-blend grilled patties with vintage cheddar, caramelised onions, hand-pickled gherkins, fresh crunch lettuce, and house signature sauce.",
    "imageUrl": "https://images.unsplash.com/photo-1568901346375-23c9450c58cd?auto=format&fit=crop&w=900&q=80",
    "isVeg": false,
    "allergens": "gluten,dairy"
  },
  {
    "group": "Burgers",
    "name": "Truffle Mushroom & Veg Craft",
    "description": "Crisp artisanal vegetable patty, infused with wild truffle mayo, vine-ripened tomatoes, and wild rocket.",
    "imageUrl": "https://images.unsplash.com/photo-1550547660-d9450f859349?auto=format&fit=crop&w=900&q=80",
    "isVeg": true,
    "allergens": "gluten,dairy"
  },
  {
    "group": "Wraps",
    "name": "Smoked Paneer & Pepper Craft Wrap",
    "description": "Tandoori smoked cottage cheese cubes, grilled bell peppers, fresh garden greens, and mint greek-yoghurt dressing in a charred tortilla wrap.",
    "imageUrl": "https://images.unsplash.com/photo-1626700051175-6818013e1d4f?auto=format&fit=crop&w=900&q=80",
    "isVeg": true,
    "allergens": "gluten,dairy"
  },
  {
    "group": "Wraps",
    "name": "Fiery Chipotle Chicken Wrap",
    "description": "Crispy buttermilk-fried chicken breast strips, pickled red onions, butterhead lettuce, and house-made smoky chipotle sauce.",
    "imageUrl": "https://images.unsplash.com/photo-1600335895229-6e75511892c8?auto=format&fit=crop&w=900&q=80",
    "isVeg": false,
    "allergens": "gluten,egg"
  },
  {
    "group": "Sides",
    "name": "Rustic Sea Salt Fries",
    "description": "Thick-cut skin-on rustic potatoes, lightly salted with pink Himalayan sea salt and rosemary dust.",
    "imageUrl": "https://images.unsplash.com/photo-1573080496219-bb080dd4f877?auto=format&fit=crop&w=900&q=80",
    "isVeg": true,
    "allergens": ""
  },
  {
    "group": "Drinks",
    "name": "House Brewed Cola",
    "description": "Refreshing draft cola brewed with organic cane sugar and a hint of lime.",
    "imageUrl": "https://images.unsplash.com/photo-1581006852262-e4307cf6283a?auto=format&fit=crop&w=900&q=80",
    "isVeg": true,
    "allergens": ""
  },
  {
    "group": "Combos",
    "name": "BiteCraft Signature Combo",
    "description": "Your choice of Signature Craft Burger served with rustic sea-salt fries and a draft house cola.",
    "imageUrl": "https://images.unsplash.com/photo-1594212699903-ec8a3eca50f5?auto=format&fit=crop&w=900&q=80",
    "isVeg": false,
    "allergens": "gluten,dairy"
  },
  {
    "group": "Desserts",
    "name": "Belgian Chocolate Fudge Velvet",
    "description": "Gourmet soft-serve vanilla bean ice cream loaded with warm Belgian chocolate fudge and toasted almond shavings.",
    "imageUrl": "https://images.unsplash.com/photo-1488900128323-21503983a07e?auto=format&fit=crop&w=900&q=80",
    "isVeg": true,
    "allergens": "dairy"
  }
];
class Stop extends Error {}
function check(ok, message) {
  if (!ok) throw new Stop(message);
}
const base = "http://127.0.0.1:" + (process.env.PORT || 4000) + "/api";
async function get(path) {
  const res = await fetch(base + path, { redirect: "error", signal: AbortSignal.timeout(7000) });
  check(res.ok, "Menu API returned HTTP " + res.status);
  return res.json();
}
function same(row, item) {
  return row.name === item.name && row.category.name === item.group &&
    row.category.isActive && row.isAvailable && Number(row.price) === 1 &&
    row.isVeg === item.isVeg && row.imageUrl === item.imageUrl &&
    row.description === item.description && !row.variants.length && !row.addons.length;
}
async function sync(tx) {
  // Match both custom codes and the fallback shown in FleetManagement.
  const targets = await tx.kiosk.findMany({
    where: { OR: [{ kioskCode: target }, { kioskCode: null, number: 1 }] },
    select: {
      id: true, enabled: true, restaurantId: true, agentVersion: true,
      restaurant: { select: { isActive: true } }, project: { select: { isActive: true } },
      allProducts: true, productIds: true,
    },
  });
  check(targets.length === 1, "Expected exactly one KIOSK-01. Check the kiosk code.");
  const [k] = targets;
  check(k.enabled && k.restaurant.isActive && k.project?.isActive !== false, "KIOSK-01 is disabled.");
  const { restaurantId } = k;
  const others = await tx.kiosk.findMany({
    where: { restaurantId, id: { not: k.id } },
    select: { allProducts: true, productIds: true },
  });
  check(!others.some(o => o.allProducts), "Another kiosk includes all shop products. Isolate the test menu first.");
  const groups = await tx.category.findMany({ where: { restaurantId } });
  const catalog = await tx.menuItem.findMany({
    where: { restaurantId, name: { in: menu.map(x => x.name), mode: "insensitive" } },
    include: { category: true, variants: true, addons: true },
  });
  const ids = [];
  let created = 0;
  for (const item of menu) {
    const { group, ...fields } = item;
    const matches = catalog.filter(x => x.name.toLowerCase() === item.name.toLowerCase());
    check(!matches.length || (matches.length === 1 && same(matches[0], item) &&
      matches[0].allergens === item.allergens), "Existing product differs. Check " + item.name + ".");
    if (matches.length) {
      ids.push(matches[0].id);
      continue;
    }
    let category = groups.find(c => c.name.toLowerCase() === group.toLowerCase());
    check(!category || (category.isActive && category.name === group), "Check the existing category " + group + ".");
    if (!apply) continue;
    if (!category) {
      category = await tx.category.create({ data: { restaurantId, name: group, displayOrder: groups.length + 1 } });
      groups.push(category);
    }
    const added = await tx.menuItem.create({
      data: { ...fields, restaurantId, categoryId: category.id, price: 1, isAvailable: true },
      select: { id: true },
    });
    ids.push(added.id);
    created++;
  }
  check(!others.some(o => o.productIds.some(id => ids.includes(id))), "A demo product is assigned to another kiosk.");
  const missing = ids.filter(id => !k.productIds.includes(id));
  if (apply && !k.allProducts && missing.length) {
    check(k.productIds.length + missing.length <= 5000, "Kiosk product limit reached.");
    await tx.kiosk.update({
      where: { id: k.id },
      data: { productIds: { push: missing } },
    });
  }
  return { k, ids, created };
}
let committed = false;
async function run() {
  check(target === "KIOSK-01" && (!flag || apply) && !extra.length, "Usage: KIOSK-01 [--apply]");
  const health = await get("/health");
  check(health.ok && health.service === "food-kiosk-api", "Expected the Food API.");
  const { k, ids, created } = await db.$transaction(sync, { isolationLevel: "Serializable", timeout: 20000 });
  if (!apply) {
    console.log("Preview only. KIOSK-01 has " + ids.length + " matching catalog entries. New products needed: " + (menu.length - ids.length));
    return;
  }
  committed = true;
  const query = new URLSearchParams({ restaurantId: k.restaurantId, kioskId: k.id });
  const { items } = await get("/menu/items?" + query);
  check(menu.every((item, n) => items.some(i => ids[n] === i.id && same(i, item))), "Kiosk menu did not return the expected products.");
  console.log("PASS KIOSK-01 | " + menu.length + " items at INR 1 each | " + created + " new | " + (k.agentVersion || "No version reported"));
  console.log("Verified product IDs", ids.join(", "));
}
run().catch(err => {
  console.error(committed ? "Database saved. Could not verify the live menu." : "No update confirmed.",
    err instanceof Stop ? err.message : err.code === "P2034" ? "Concurrent changes. Retry." : "Check the API container and database connection.");
  process.exitCode = 1;
}).finally(() => db.$disconnect());
