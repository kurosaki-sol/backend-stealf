import { Router } from "express";
import { FaucetController } from "../controllers/FaucetController";
import { verifyAuth } from "../middleware/verifyAuth";

const router = Router();

router.get("/status", verifyAuth, FaucetController.getStatus);
router.post("/claim", verifyAuth, FaucetController.claim);

export default router;
