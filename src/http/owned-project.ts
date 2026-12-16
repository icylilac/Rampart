import { db } from "../lib/db";
import { notFound } from "../lib/errors";

/** A project the user owns and hasn't deleted; anyone else's looks like it doesn't exist. */
export async function ownedProject(userId: string, id: string) {
  const project = await db().project.findFirst({ where: { id, ownerId: userId, archivedAt: null } });
  if (!project) throw notFound("Project");
  return project;
}
