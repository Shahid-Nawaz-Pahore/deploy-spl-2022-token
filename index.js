import express from "express";
import dotenv from "dotenv";
import {
  Connection,
  PublicKey,
  Keypair,
  Transaction,
  SystemProgram,
  sendAndConfirmTransaction,
  sendAndConfirmRawTransaction,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  ExtensionType,
  getMintLen,
  TYPE_SIZE,
  LENGTH_SIZE,
  createAssociatedTokenAccount,
  mintTo,
  setAuthority,
  tokenMetadataInitializeWithRentTransfer,
  createInitializeMintInstruction,
  createInitializeMetadataPointerInstruction,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync,
  createMintToInstruction,
  createSetAuthorityInstruction,
  AuthorityType,
} from "@solana/spl-token";
import { createInitializeInstruction, pack } from "@solana/spl-token-metadata";

dotenv.config();

const app = express();
app.use(express.json());

const RPC_URL = process.env.RPC_URL;
const PORT = Number(process.env.PORT || 3000);
const CREATOR_SECRET_KEY_JSON = process.env.CREATOR_SECRET_KEY_JSON;

if (!RPC_URL) throw new Error("Missing RPC_URL in .env");
if (!CREATOR_SECRET_KEY_JSON) throw new Error("Missing CREATOR_SECRET_KEY_JSON in .env");

const connection = new Connection(RPC_URL, "confirmed");

// backend signer (payer + initial mint authority)
const serverWallet = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(CREATOR_SECRET_KEY_JSON))
);

// static token config
const TOKEN_CONFIG = {
  name: "LaunchX Coin",
  symbol: "LX",
  uri: "https://brown-sophisticated-galliform-885.mypinata.cloud/ipfs/bafkreihd4y3kt2eaomid6uaedgcbnb2biuvylhutuo3z3vewwunkac5f5i?pinataGatewayToken=WcBvwy4p_johkMIKc7l02v63-v2zgq1f1ckZfYW8GgPoTrUOMLwXYGi5e14-cX2V",
  decimals: 9,
  supplyRaw: 4_200_000_000n * 10n ** 9n, // 4.2B whole tokens at 9 decimals
};

function getRequiredMintLen() {
  const metadataForSize = {
    mint: serverWallet.publicKey,
    name: TOKEN_CONFIG.name,
    symbol: TOKEN_CONFIG.symbol,
    uri: TOKEN_CONFIG.uri,
    additionalMetadata: [],
  };

  // TokenMetadata is variable-length TLV data, so its bytes are added manually.
  const metadataExtensionLen = TYPE_SIZE + LENGTH_SIZE + pack(metadataForSize).length;
  return getMintLen([ExtensionType.MetadataPointer]) + metadataExtensionLen;
}

function buildCreateTokenTx(ownerPubkey, feePayerPubkey, lamports, mintLen) {
  const mint = Keypair.generate();

  const ata = getAssociatedTokenAddressSync(
    mint.publicKey,
    ownerPubkey,
    false,
    TOKEN_2022_PROGRAM_ID
  );

  const tx = new Transaction();

  tx.add(
    SystemProgram.createAccount({
      fromPubkey: serverWallet.publicKey,
      newAccountPubkey: mint.publicKey,
      space: mintLen,
      lamports,
      programId: TOKEN_2022_PROGRAM_ID,
    })
  );

  tx.add(
    createInitializeMetadataPointerInstruction(
      mint.publicKey,
      serverWallet.publicKey,
      mint.publicKey,
      TOKEN_2022_PROGRAM_ID
    )
  );

  tx.add(
    createInitializeMintInstruction(
      mint.publicKey,
      TOKEN_CONFIG.decimals,
      serverWallet.publicKey,
      null,
      TOKEN_2022_PROGRAM_ID
    )
  );

  tx.add(
    createInitializeInstruction({
      programId: TOKEN_2022_PROGRAM_ID,
      metadata: mint.publicKey,
      updateAuthority: serverWallet.publicKey,
      mint: mint.publicKey,
      mintAuthority: serverWallet.publicKey,
      name: TOKEN_CONFIG.name,
      symbol: TOKEN_CONFIG.symbol,
      uri: TOKEN_CONFIG.uri,
    })
  );

  tx.add(
    createAssociatedTokenAccountInstruction(
      serverWallet.publicKey,
      ata,
      ownerPubkey,
      mint.publicKey,
      TOKEN_2022_PROGRAM_ID
    )
  );

  tx.add(
    createMintToInstruction(
      mint.publicKey,
      ata,
      serverWallet.publicKey,
      TOKEN_CONFIG.supplyRaw,
      [],
      TOKEN_2022_PROGRAM_ID
    )
  );

  tx.add(
    createSetAuthorityInstruction(
      mint.publicKey,
      serverWallet.publicKey,
      AuthorityType.MintTokens,
      null,
      [],
      TOKEN_2022_PROGRAM_ID
    )
  );

  tx.feePayer = feePayerPubkey;
  return { tx, mint, ata, mintLen };
}

app.post("/token/deploy/prepare", async (req, res) => {
  try {
    if (!req.body?.userPubkey) {
      return res.status(400).json({ error: "userPubkey is required" });
    }

    const userPubkey = new PublicKey(req.body.userPubkey);
    const mintLen = getRequiredMintLen();
    const lamports = await connection.getMinimumBalanceForRentExemption(mintLen);
    const { tx, mint } = buildCreateTokenTx(userPubkey, userPubkey, lamports, mintLen);

    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;

    tx.partialSign(mint, serverWallet);

    const serialized = tx.serialize({ requireAllSignatures: false }).toString("base64");

    return res.json({
      txBase64: serialized,
      mint: mint.publicKey.toBase58(),
      blockhash,
      lastValidBlockHeight,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message || "prepare failed" });
  }
});

app.post("/token/deploy/prepare-user", async (req, res) => {
  try {
    if (!req.body?.userPubkey) {
      return res.status(400).json({ error: "userPubkey is required" });
    }

    const userPubkey = new PublicKey(req.body.userPubkey);
    const mint = Keypair.generate();
    const mintLen = getRequiredMintLen();
    const lamports = await connection.getMinimumBalanceForRentExemption(mintLen);

    const ata = getAssociatedTokenAddressSync(
      mint.publicKey,
      userPubkey,
      false,
      TOKEN_2022_PROGRAM_ID
    );

    const tx = new Transaction();
    tx.add(
      SystemProgram.createAccount({
        fromPubkey: userPubkey,
        newAccountPubkey: mint.publicKey,
        space: mintLen,
        lamports,
        programId: TOKEN_2022_PROGRAM_ID,
      })
    );

    tx.add(
      createInitializeMetadataPointerInstruction(
        mint.publicKey,
        userPubkey,
        mint.publicKey,
        TOKEN_2022_PROGRAM_ID
      )
    );

    tx.add(
      createInitializeMintInstruction(
        mint.publicKey,
        TOKEN_CONFIG.decimals,
        userPubkey,
        null,
        TOKEN_2022_PROGRAM_ID
      )
    );

    tx.add(
      createInitializeInstruction({
        programId: TOKEN_2022_PROGRAM_ID,
        metadata: mint.publicKey,
        updateAuthority: userPubkey,
        mint: mint.publicKey,
        mintAuthority: userPubkey,
        name: TOKEN_CONFIG.name,
        symbol: TOKEN_CONFIG.symbol,
        uri: TOKEN_CONFIG.uri,
      })
    );

    tx.add(
      createAssociatedTokenAccountInstruction(
        userPubkey,
        ata,
        userPubkey,
        mint.publicKey,
        TOKEN_2022_PROGRAM_ID
      )
    );

    tx.add(
      createMintToInstruction(
        mint.publicKey,
        ata,
        userPubkey,
        TOKEN_CONFIG.supplyRaw,
        [],
        TOKEN_2022_PROGRAM_ID
      )
    );

    tx.add(
      createSetAuthorityInstruction(
        mint.publicKey,
        userPubkey,
        AuthorityType.MintTokens,
        null,
        [],
        TOKEN_2022_PROGRAM_ID
      )
    );

    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.feePayer = userPubkey;

    // Only mint keypair signs here; user wallet signs and broadcasts from frontend.
    tx.partialSign(mint);

    return res.json({
      txBase64: tx.serialize({ requireAllSignatures: false }).toString("base64"),
      mint: mint.publicKey.toBase58(),
      ata: ata.toBase58(),
      blockhash,
      lastValidBlockHeight,
      owner: userPubkey.toBase58(),
      supplyRaw: TOKEN_CONFIG.supplyRaw.toString(),
      decimals: TOKEN_CONFIG.decimals,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message || "prepare-user failed" });
  }
});

app.post("/token/deploy/submit", async (req, res) => {
  try {
    const { signedTxBase64 } = req.body || {};
    if (!signedTxBase64) {
      return res.status(400).json({ error: "signedTxBase64 is required" });
    }

    const raw = Buffer.from(signedTxBase64, "base64");
    const sig = await sendAndConfirmRawTransaction(connection, raw, { commitment: "confirmed" });

    return res.json({ signature: sig });
  } catch (e) {
    return res.status(500).json({ error: e.message || "submit failed" });
  }
});

app.post("/create-token", async (req, res) => {
  try {
    const ownerInput = req.body?.ownerPubkey || req.body?.userPubkey;
    const ownerPubkey = ownerInput
      ? new PublicKey(ownerInput)
      : serverWallet.publicKey;
    const mint = Keypair.generate();

    // Step 1: Create mint with metadata pointer extension and initialize mint.
    const mintLen = getMintLen([ExtensionType.MetadataPointer]);
    const lamports = await connection.getMinimumBalanceForRentExemption(mintLen);
    const initMintTx = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: serverWallet.publicKey,
        newAccountPubkey: mint.publicKey,
        space: mintLen,
        lamports,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeMetadataPointerInstruction(
        mint.publicKey,
        serverWallet.publicKey,
        mint.publicKey,
        TOKEN_2022_PROGRAM_ID
      ),
      createInitializeMintInstruction(
        mint.publicKey,
        TOKEN_CONFIG.decimals,
        serverWallet.publicKey,
        null,
        TOKEN_2022_PROGRAM_ID
      )
    );
    const signatureInit = await sendAndConfirmTransaction(
      connection,
      initMintTx,
      [serverWallet, mint],
      { commitment: "confirmed" }
    );

    // Step 2: Initialize token metadata with rent top-up if needed.
    const signatureMetadata = await tokenMetadataInitializeWithRentTransfer(
      connection,
      serverWallet,
      mint.publicKey,
      serverWallet.publicKey,
      serverWallet,
      TOKEN_CONFIG.name,
      TOKEN_CONFIG.symbol,
      TOKEN_CONFIG.uri,
      [],
      { commitment: "confirmed" },
      TOKEN_2022_PROGRAM_ID
    );

    // Step 3: Create ATA for owner, mint supply, then disable mint authority.
    const ata = await createAssociatedTokenAccount(
      connection,
      serverWallet,
      mint.publicKey,
      ownerPubkey,
      { commitment: "confirmed" },
      TOKEN_2022_PROGRAM_ID
    );

    const signatureMint = await mintTo(
      connection,
      serverWallet,
      mint.publicKey,
      ata,
      serverWallet,
      TOKEN_CONFIG.supplyRaw,
      [],
      { commitment: "confirmed" },
      TOKEN_2022_PROGRAM_ID
    );

    const signatureDisableMint = await setAuthority(
      connection,
      serverWallet,
      mint.publicKey,
      serverWallet,
      AuthorityType.MintTokens,
      null,
      [],
      { commitment: "confirmed" },
      TOKEN_2022_PROGRAM_ID
    );

    return res.json({
      ok: true,
      signatures: {
        initializeMint: signatureInit,
        initializeMetadata: signatureMetadata,
        mintTo: signatureMint,
        disableMintAuthority: signatureDisableMint,
      },
      mint: mint.publicKey.toBase58(),
      owner: ownerPubkey.toBase58(),
      ata: ata.toBase58(),
      supplyRaw: TOKEN_CONFIG.supplyRaw.toString(),
      decimals: TOKEN_CONFIG.decimals,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message || "create-token failed" });
  }
});

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`API on :${PORT}`);
    console.log("Server wallet:", serverWallet.publicKey.toBase58());
  });
}

export default app;