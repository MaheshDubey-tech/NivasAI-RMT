import "dotenv/config";
import { PrismaClient, Priority, Role, TicketStatus } from "@prisma/client";
import { hashPassword } from "../src/auth/credentials";

const prisma = new PrismaClient();
const categories: { name: string; department: string; issues: [string, string, Priority][] }[] = [
  { name: "Plumbing", department: "Plumbing", issues: [["Water leakage", "Water leaking from a pipe, fixture or ceiling.", Priority.HIGH], ["Blocked drainage", "Slow or blocked drains in a home or common area.", Priority.MEDIUM], ["Low water pressure", "Water pressure is below normal levels.", Priority.MEDIUM], ["Damaged pipes", "A broken or damaged water pipe.", Priority.HIGH], ["Overflowing water tank", "An overhead or underground tank is overflowing.", Priority.HIGH]] },
  { name: "Electrical", department: "Electrical", issues: [["Power outage", "Loss of power in a flat or shared area.", Priority.HIGH], ["Faulty wiring", "Electrical wiring is damaged or malfunctioning.", Priority.HIGH], ["Lift power failure", "Power interruption affecting a lift.", Priority.HIGH], ["Streetlight malfunction", "A common area or street light is not working.", Priority.LOW], ["Exposed electrical wires", "Live or exposed electrical wiring presents a safety hazard.", Priority.URGENT]] },
  { name: "Lift and Elevator", department: "Lift Maintenance", issues: [["Lift malfunction", "A lift is out of service or operating incorrectly.", Priority.HIGH], ["Person trapped in lift", "Someone is trapped inside an elevator.", Priority.URGENT], ["Unusual noise", "An elevator is making an unusual sound.", Priority.MEDIUM], ["Door malfunction", "Elevator doors do not open or close properly.", Priority.HIGH], ["Delayed maintenance", "Scheduled lift maintenance has not taken place.", Priority.MEDIUM]] },
  { name: "Sanitation", department: "Housekeeping", issues: [["Garbage accumulation", "Waste is accumulating in a common area.", Priority.MEDIUM], ["Overflowing bins", "A waste bin is full and needs service.", Priority.MEDIUM], ["Pest infestation", "Pests are present in a flat or shared space.", Priority.HIGH], ["Dirty common areas", "A shared area needs cleaning.", Priority.LOW], ["Sewage smell", "An unpleasant sewage odour is present.", Priority.HIGH]] },
  { name: "Security", department: "Security", issues: [["CCTV malfunction", "A security camera is not functioning.", Priority.MEDIUM], ["Unauthorised entry", "An unapproved person entered the premises.", Priority.HIGH], ["Broken security gate", "A society access gate is damaged.", Priority.HIGH], ["Security guard absence", "A scheduled security post is unattended.", Priority.MEDIUM], ["Suspicious activity", "Potentially suspicious activity needs review.", Priority.HIGH]] },
  { name: "Structural", department: "Civil Maintenance", issues: [["Wall cracks", "Cracks have appeared in a wall.", Priority.MEDIUM], ["Ceiling leakage", "Water is leaking through a ceiling.", Priority.HIGH], ["Damaged staircase", "A staircase requires repair.", Priority.HIGH], ["Broken floor tiles", "A common area has broken or loose floor tiles.", Priority.MEDIUM], ["Damaged railings", "A safety railing is loose or damaged.", Priority.HIGH]] },
  { name: "Water Supply", department: "Plumbing", issues: [["No water supply", "A flat or building has no water supply.", Priority.HIGH], ["Irregular water supply", "Water supply is intermittent or unreliable.", Priority.MEDIUM], ["Contaminated water", "Water appears contaminated or unsafe.", Priority.URGENT], ["Insufficient storage", "Water storage capacity is insufficient.", Priority.MEDIUM], ["Water wastage", "Water is being wasted in a common area.", Priority.LOW]] },
  { name: "Parking", department: "Security", issues: [["Illegal parking", "A vehicle is parked in an unauthorised space.", Priority.LOW], ["Blocked entrance", "A vehicle or object is blocking an entrance.", Priority.HIGH], ["Parking disputes", "A parking allocation dispute needs mediation.", Priority.LOW], ["Damaged parking area", "The parking surface or marking needs repair.", Priority.MEDIUM], ["EV charging malfunction", "An EV charging point is not working.", Priority.MEDIUM]] },
  { name: "Amenities", department: "Facilities", issues: [["Gym equipment damage", "Shared gym equipment is damaged.", Priority.MEDIUM], ["Garden maintenance", "A shared garden needs maintenance.", Priority.LOW], ["Clubhouse maintenance", "The clubhouse requires repair or upkeep.", Priority.LOW], ["Swimming pool maintenance", "A shared swimming pool needs attention.", Priority.MEDIUM], ["Playground damage", "Playground equipment or surfaces are damaged.", Priority.HIGH]] },
  { name: "Community", department: "Community Management", issues: [["Loud music", "Excessive music noise is disturbing residents.", Priority.LOW], ["Construction noise", "Construction noise is disturbing residents.", Priority.MEDIUM], ["Pet-related disturbance", "A pet-related disturbance needs attention.", Priority.LOW], ["Common-area misuse", "A shared area is being misused.", Priority.LOW], ["Neighbour disputes", "A dispute between neighbours needs mediation.", Priority.MEDIUM]] },
];

async function main() {
  const society = await prisma.society.upsert({ where: { slug: "nivas-residency" }, update: {}, create: { name: "Nivas Residency", slug: "nivas-residency" } });
  const bootstrapEmail = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  const bootstrapPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (Boolean(bootstrapEmail) !== Boolean(bootstrapPassword)) throw new Error("Set both BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD, or leave both unset");
  if (bootstrapEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(bootstrapEmail)) throw new Error("BOOTSTRAP_ADMIN_EMAIL must be a valid email address");
  if (bootstrapPassword && bootstrapPassword.length < 12) throw new Error("BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters");
  const oldLiftCategory = await prisma.issueCategory.findFirst({ where: { societyId: society.id, name: "Lift & Elevator" } });
  const exactLiftCategory = await prisma.issueCategory.findFirst({ where: { societyId: society.id, name: "Lift and Elevator" } });
  if (oldLiftCategory && exactLiftCategory) {
    await prisma.issueKnowledgeBase.updateMany({ where: { societyId: society.id, categoryId: oldLiftCategory.id }, data: { categoryId: exactLiftCategory.id } });
    await prisma.ticket.updateMany({ where: { societyId: society.id, categoryId: oldLiftCategory.id }, data: { categoryId: exactLiftCategory.id } });
    await prisma.issueCategory.delete({ where: { id: oldLiftCategory.id } });
  } else if (oldLiftCategory) {
    await prisma.issueCategory.update({ where: { id: oldLiftCategory.id }, data: { name: "Lift and Elevator" } });
  }
  const departments = new Map<string, string>();
  for (const name of new Set(categories.map((c) => c.department).concat(["Community Management"]))) {
    const item = await prisma.department.upsert({ where: { societyId_name: { societyId: society.id, name } }, update: {}, create: { societyId: society.id, name } });
    departments.set(name, item.id);
  }
  const categoryIds = new Map<string, string>();
  for (const group of categories) {
    const category = await prisma.issueCategory.upsert({ where: { societyId_name: { societyId: society.id, name: group.name } }, update: {}, create: { societyId: society.id, name: group.name } });
    categoryIds.set(group.name, category.id);
    for (const [name, description, defaultPriority] of group.issues) {
      await prisma.issueKnowledgeBase.upsert({ where: { societyId_name: { societyId: society.id, name } }, update: { description, defaultPriority, categoryId: category.id, departmentId: departments.get(group.department)! }, create: { societyId: society.id, categoryId: category.id, departmentId: departments.get(group.department)!, name, description, defaultPriority } });
    }
  }
  for (const tower of ["Tower A", "Tower B", "Tower C"]) {
    const building = await prisma.building.upsert({ where: { societyId_name: { societyId: society.id, name: tower } }, update: {}, create: { societyId: society.id, name: tower } });
    for (let floorNumber = 1; floorNumber <= 5; floorNumber++) {
      const floor = await prisma.floor.upsert({ where: { buildingId_number: { buildingId: building.id, number: floorNumber } }, update: {}, create: { buildingId: building.id, number: floorNumber } });
      for (let flatNumber = 1; flatNumber <= 4; flatNumber++) {
        const number = `${floorNumber}${String(flatNumber).padStart(2, "0")}`;
        await prisma.flat.upsert({ where: { floorId_number: { floorId: floor.id, number } }, update: {}, create: { floorId: floor.id, number } });
      }
    }
  }
  const flats = await prisma.flat.findMany({ where: { floor: { building: { societyId: society.id } } }, include: { floor: { include: { building: true } } }, orderBy: [{ floor: { building: { name: "asc" } } }, { floor: { number: "asc" } }, { number: "asc" }] });
  const accounts = [
    { name: "Aarav Mehta", email: "resident@nivas.demo", role: Role.RESIDENT, flatId: flats[0].id },
    ...Array.from({ length: 11 }, (_, i) => ({ name: ["Diya Shah", "Kabir Rao", "Anaya Iyer", "Vivaan Patel", "Myra Joshi", "Arjun Nair", "Sara Khan", "Reyansh Das", "Ishita Sen", "Aditya Roy", "Kiara Menon"][i], email: `resident${i + 2}@nivas.demo`, role: Role.RESIDENT, flatId: flats[i + 1].id })),
    { name: "Nivas Call Test Resident 1", email: "phone-test-8097074146@nivas.demo", phone: "8097074146", role: Role.RESIDENT, flatId: flats[12].id },
    { name: "Nivas Call Test Resident 2", email: "phone-test-8668998536@nivas.demo", phone: "8668998536", role: Role.RESIDENT, flatId: flats[13].id },
    { name: "Nivas Admin", email: process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase() || "admin@nivas.demo", role: Role.ADMIN, flatId: null },
    { name: "Ravi Kumar", email: "authority@nivas.demo", role: Role.AUTHORITY, flatId: null, departmentId: departments.get("Plumbing")! },
    { name: "Neha Verma", email: "authority2@nivas.demo", role: Role.AUTHORITY, flatId: null, departmentId: departments.get("Electrical")! },
    { name: "Imran Shaikh", email: "authority3@nivas.demo", role: Role.AUTHORITY, flatId: null, departmentId: departments.get("Housekeeping")! },
  ];
  if (bootstrapEmail) {
    const existingAdmin = await prisma.user.findFirst({ where: { societyId: society.id, role: Role.ADMIN }, orderBy: { createdAt: "asc" } });
    if (existingAdmin && existingAdmin.email !== bootstrapEmail) {
      const emailInUse = await prisma.user.findFirst({ where: { societyId: society.id, email: bootstrapEmail, id: { not: existingAdmin.id } }, select: { id: true } });
      if (emailInUse) throw new Error("BOOTSTRAP_ADMIN_EMAIL is already assigned to another account");
      await prisma.user.update({ where: { id: existingAdmin.id }, data: { email: bootstrapEmail } });
    }
  }
  for (const account of accounts) await prisma.user.upsert({ where: { societyId_email: { societyId: society.id, email: account.email } }, update: { name: account.name, role: account.role, flatId: account.flatId, departmentId: "departmentId" in account ? account.departmentId : null, ...( "phone" in account ? { phone: account.phone } : {}) }, create: { ...account, societyId: society.id } });
  if (bootstrapEmail && bootstrapPassword) {
    const admin = await prisma.user.findFirst({ where: { societyId: society.id, role: Role.ADMIN }, orderBy: { createdAt: "asc" } });
    if (!admin) throw new Error("Seed an administrator before setting bootstrap credentials");
    const emailInUse = await prisma.user.findFirst({ where: { societyId: society.id, email: bootstrapEmail, id: { not: admin.id } }, select: { id: true } });
    if (emailInUse) throw new Error("BOOTSTRAP_ADMIN_EMAIL is already assigned to another account");
    await prisma.user.update({ where: { id: admin.id }, data: { email: bootstrapEmail, passwordHash: admin.passwordHash ?? await hashPassword(bootstrapPassword) } });
  }
  const residentUsers = await prisma.user.findMany({ where: { societyId: society.id, role: Role.RESIDENT }, orderBy: { email: "asc" } });
  const issueRows = await prisma.issueKnowledgeBase.findMany({ where: { societyId: society.id }, include: { category: true } });
  const samples: { issue: string; description: string; status: TicketStatus; priority: Priority }[] = [
    { issue: "Water leakage", description: "There is a leak below the kitchen sink. Please inspect the pipe.", status: TicketStatus.SUBMITTED, priority: Priority.HIGH },
    { issue: "Lift malfunction", description: "The lift in Tower A stops between floors sometimes.", status: TicketStatus.UNDER_REVIEW, priority: Priority.HIGH },
    { issue: "Dirty common areas", description: "The lobby floor needs cleaning this evening.", status: TicketStatus.ASSIGNED, priority: Priority.LOW },
    { issue: "Streetlight malfunction", description: "The light outside Tower B entrance is off.", status: TicketStatus.IN_PROGRESS, priority: Priority.LOW },
    { issue: "Blocked drainage", description: "The drain near the basement parking is blocked.", status: TicketStatus.RESOLVED, priority: Priority.MEDIUM },
    { issue: "CCTV malfunction", description: "Camera by the west gate has been offline since yesterday.", status: TicketStatus.REOPENED, priority: Priority.MEDIUM },
    { issue: "Wall cracks", description: "A small crack has appeared beside the stairwell on floor 3.", status: TicketStatus.SUBMITTED, priority: Priority.MEDIUM },
    { issue: "Garbage accumulation", description: "Garbage is accumulating near the service entrance.", status: TicketStatus.ASSIGNED, priority: Priority.MEDIUM },
    { issue: "Low water pressure", description: "Water pressure has been low in the morning for three days.", status: TicketStatus.IN_PROGRESS, priority: Priority.MEDIUM },
    { issue: "Gym equipment damage", description: "The treadmill belt is damaged and should be checked.", status: TicketStatus.RESOLVED, priority: Priority.MEDIUM },
    { issue: "Broken security gate", description: "The side gate does not latch when closed.", status: TicketStatus.SUBMITTED, priority: Priority.HIGH },
    { issue: "Construction noise", description: "Construction work continued after the permitted evening hours.", status: TicketStatus.UNDER_REVIEW, priority: Priority.MEDIUM },
    { issue: "Damaged staircase", description: "One stair tile is loose on the second floor.", status: TicketStatus.ASSIGNED, priority: Priority.HIGH },
    { issue: "Overflowing bins", description: "The recycling bins are full and overflowing.", status: TicketStatus.IN_PROGRESS, priority: Priority.MEDIUM },
    { issue: "Water wastage", description: "A sprinkler is running continuously in the garden.", status: TicketStatus.RESOLVED, priority: Priority.LOW },
  ];
  const authority = await prisma.user.findFirst({ where: { societyId: society.id, role: Role.AUTHORITY }, orderBy: { email: "asc" } });
  const year = new Date().getUTCFullYear();
  await prisma.ticketCounter.upsert({ where: { societyId_year: { societyId: society.id, year } }, update: {}, create: { societyId: society.id, year, value: samples.length } });
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]; const issue = issueRows.find((row) => row.name === sample.issue)!; const resident = residentUsers[i % residentUsers.length];
    const ticketNumber = `NIV-${year}-${String(i + 1).padStart(4, "0")}`;
    const ticket = await prisma.ticket.upsert({ where: { ticketNumber }, update: {}, create: { ticketNumber, societyId: society.id, residentId: resident.id, flatId: resident.flatId!, categoryId: issue.categoryId, issueId: issue.id, description: sample.description, summary: sample.description, priority: sample.priority, status: sample.status, departmentId: issue.departmentId } });
    const already = await prisma.ticketUpdate.findFirst({ where: { ticketId: ticket.id } });
    if (!already) await prisma.ticketUpdate.create({ data: { ticketId: ticket.id, actorId: resident.id, status: sample.status, comment: "Demonstration complaint history" } });
    if (([TicketStatus.ASSIGNED, TicketStatus.IN_PROGRESS] as TicketStatus[]).includes(sample.status) && authority) {
      const assignment = await prisma.ticketAssignment.findFirst({ where: { ticketId: ticket.id, authorityId: authority.id, endedAt: null } });
      if (!assignment) await prisma.ticketAssignment.create({ data: { ticketId: ticket.id, authorityId: authority.id, assignedBy: "seed" } });
    }
  }
  console.info(`Seeded ${categories.reduce((count, category) => count + category.issues.length, 0)} issues, ${accounts.length} accounts and ${samples.length} demonstration tickets.`);
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => prisma.$disconnect());
