import { sendUatDelivery, relayAuthorized } from "@/lib/uat-delivery-relay";
import { db } from "@/lib/db";
import { z } from "zod";
export const maxDuration=60;
export const POST=sendUatDelivery;
export async function GET(request:Request) {
  if(!relayAuthorized(request)) return Response.json({error:"unauthorized"},{status:401});
  const ids=z.array(z.uuid()).max(40).safeParse(new URL(request.url).searchParams.getAll("id"));
  if(!ids.success || !ids.data.length) return Response.json({error:"invalid ids"},{status:400});
  const rows=await db()`SELECT id,channel,status,provider_reference AS reference FROM uat_delivery_dispatches WHERE id IN ${db()(ids.data)}`;
  return Response.json({rows},{headers:{'cache-control':'private, no-store'}});
}
