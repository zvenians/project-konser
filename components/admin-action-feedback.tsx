"use client";

import { useEffect } from "react";
import { toast } from "sonner";

export function AdminActionFeedback({
  id,
  message,
}: {
  id: string;
  message: string;
}) {
  useEffect(() => {
    toast.success(message, { id });
  }, [id, message]);
  return null;
}
