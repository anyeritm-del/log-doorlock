"use server";

import { requireSession, canAccessHotel } from "@/lib/authz";
import { getHotel } from "@/lib/registry";
import {
  readSheetRows,
  appendSheetRows,
  listTabNames,
  LOG_HEADER_ROW,
  V1_HEADER_ROW,
  V3_HEADER_ROW,
  V4_HEADER_ROW,
  moveRowsToBackupTab,
  writeHeaderRow,
} from "@/lib/googleSheets";
import { parseUploadedFile, parseUploadedTable } from "@/lib/uploadParsing";
import {
  checkExportRoomFloor,
  eventExportToRows,
  findEventExport,
  hotelUsesEventExport,
  resolveExportRoom,
} from "@/lib/eventExport";
import {
  classifyRow,
  countReadableRows,
  detectSheetFormat,
  rawLogRowFromCells,
  rowToCells,
  rowDedupeKey,
  type RawLogRow,
  type RawLogRowV3,
  type SheetFormat,
} from "@/lib/parseCard";
import { backupTabFor } from "@/lib/floorTabs";
import {
  addRoomsToRoster,
  isReservedFloorName,
  listFloorNames,
  listFloorsForRoom,
  listRoomRoster,
  upkeyTabFor,
} from "@/lib/rooms";
import { chooseUpkeyFloor } from "@/lib/upkey";
import { hotelNamesMatch, parseUpkeyPdf, UpkeyPdfError } from "@/lib/upkeyPdf";
import type { HotelRecord } from "@/lib/registry";

export interface UploadState {
  status: "idle" | "success" | "error";
  message?: string;
  added?: number;
  skipped?: number;
  skippedUnknown?: number;
  unknownRooms?: string[];
  /** Set when the target floor holds only rows the app can't read; the form then offers to move
   * them to a backup tab (see moveRowsToBackupTab). */
  offerBackup?: boolean;
}

export async function uploadLogAction(
  _prevState: UploadState,
  formData: FormData
): Promise<UploadState> {
  const session = await requireSession();

  const hotelId = String(formData.get("hotelId") ?? "");
  if (!canAccessHotel(session, hotelId)) {
    return { status: "error", message: "You don't have access to this hotel." };
  }

  const hotel = await getHotel(hotelId);
  if (!hotel) return { status: "error", message: "Unknown hotel." };

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return { status: "error", message: "Choose a file to upload." };
  }
  if (/\.pdf$/i.test(file.name)) {
    return uploadUpkeyPdf(hotel, Buffer.from(await file.arrayBuffer()));
  }

  let floorName = String(formData.get("floorName") ?? "").trim();
  if (floorName === "__new__") {
    floorName = String(formData.get("newFloorName") ?? "").trim();
  }
  if (!floorName) {
    return { status: "error", message: "Choose or name a floor." };
  }
  if (isReservedFloorName(floorName)) {
    return { status: "error", message: `"${floorName}" is a reserved name — choose another.` };
  }

  if (!/\.(xlsx|xls|csv)$/i.test(file.name)) {
    return { status: "error", message: "Only .pdf, .xlsx, .xls, or .csv files are supported." };
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const existingTabs = await listTabNames(hotel.sheetId);
  const floorExists = existingTabs.includes(floorName);
  let existingSheetRows = floorExists ? await readSheetRows(hotel.sheetId, floorName) : [];

  const eventExport = findEventExport(await parseUploadedTable(buffer, file.name));
  let targetFormat: SheetFormat;
  let parsedRows: RawLogRow[];
  let toSheetCells = rowToCells;
  let roomToRegister: string | null = null;

  if (eventExport) {
    // Per-room event export (Aston Cilegon, Aston Serang): no Room column, so the room comes
    // from the file name. Rows are stored as v4, the export's own columns plus Room.
    if (!hotelUsesEventExport(hotel.hotelName)) {
      return {
        status: "error",
        message: `This per-room export format is only enabled for Aston Cilegon and Aston Serang, not ${hotel.hotelName}.`,
      };
    }
    const exportRoom = resolveExportRoom(file.name, eventExport.title);
    if ("error" in exportRoom) return { status: "error", message: exportRoom.error };
    const { room } = exportRoom;
    // The room is known for sure from the file, so the upload registers it on the chosen floor
    // (below, once every check has passed) after making sure that floor fits the room.
    const roomFloorCheck = checkExportRoomFloor(room, floorName, await listFloorsForRoom(hotel.sheetId, room));
    if ("error" in roomFloorCheck) return { status: "error", message: roomFloorCheck.error };
    roomToRegister = room;
    if (floorExists && detectSheetFormat(existingSheetRows[0] ?? []) !== "v4") {
      const filled = filledRowNumbers(existingSheetRows);
      // Rows the app can't read (e.g. an earlier upload of this export in the wrong layout) can be
      // moved aside, but only when the user ticks the box and none of the rows are readable.
      const allUnreadable = filled.length > 0 && countReadableRows(existingSheetRows) === 0;
      if (allUnreadable && formData.get("moveUnreadableToBackup") === "on") {
        const backupName = backupTabFor(floorName, new Date());
        await moveRowsToBackupTab(hotel.sheetId, floorName, existingSheetRows, backupName);
        existingSheetRows = [existingSheetRows[0] ?? []];
      } else if (filled.length > 0) {
        return {
          status: "error",
          message: allUnreadable
            ? `${floorName} has ${filled.length} old row${filled.length === 1 ? "" : "s"} the app can't read ` +
              `(first at row ${filled[0]}). Tick "Move old rows to a backup tab", choose the file again and upload.`
            : `${floorName} already holds door lock data in another format (${filled.length} ` +
              `row${filled.length === 1 ? "" : "s"} with content, first at row ${filled[0]}), so this ` +
              `export can't be added to it. Delete those rows in the Google Sheet (keep row 1) and upload again.`,
          offerBackup: allUnreadable,
        };
      }
      // A floor with only a header can switch to the export layout safely.
      await writeHeaderRow(hotel.sheetId, floorName, V4_HEADER_ROW, existingSheetRows[0]);
    }
    targetFormat = "v4";
    parsedRows = eventExportToRows(eventExport.headerRow, eventExport.dataRows, room);
    toSheetCells = eventRowToSheetCells;
  } else {
    const { headerRow: uploadedHeaderRow, dataRows: uploadedDataRows } = await parseUploadedFile(
      buffer,
      file.name
    );
    // The destination floor's own header is authoritative for how already-stored data reads
    // back; only for a brand-new floor do we fall back to the uploaded file's own header.
    targetFormat = floorExists
      ? detectSheetFormat(existingSheetRows[0] ?? [])
      : detectSheetFormat(uploadedHeaderRow ?? []);
    if (targetFormat === "v3") {
      return {
        status: "error",
        message: `${floorName} holds Upkey lock audit data. Upload the room's Upkey PDF instead.`,
      };
    }
    if (targetFormat === "v4") {
      return {
        status: "error",
        message: `${floorName} holds per-room export data. Upload the room's export (e.g. "Room 200.xlsx") instead.`,
      };
    }
    parsedRows = uploadedDataRows.map((cells) => rawLogRowFromCells(cells, targetFormat));
  }
  if (parsedRows.length === 0) {
    return { status: "error", message: "No data rows found in that file." };
  }
  if (roomToRegister) await addRoomsToRoster(hotel.sheetId, floorName, [roomToRegister]);

  // Room rows are only accepted for numbers registered on this floor (a per-room export's
  // room was just registered above) — a floor
  // with no roster (including a brand-new one) rejects all room rows, which is what
  // enforces "register rooms before uploading." Master keys and New Guest markers are
  // never validated against the roster.
  const roster = new Set(await listRoomRoster(hotel.sheetId, floorName));
  const unknownRooms = new Set<string>();
  const acceptedRows = parsedRows.filter((row) => {
    const classified = classifyRow(row);
    if (classified?.kind !== "room") return true;
    if (roster.has(classified.room)) return true;
    unknownRooms.add(classified.room);
    return false;
  });
  const skippedUnknown = parsedRows.length - acceptedRows.length;

  const existingRows = existingSheetRows.slice(1).map((cells) => rawLogRowFromCells(cells, targetFormat));
  const existingKeys = new Set(existingRows.map(rowDedupeKey));

  const newRows = acceptedRows.filter((r) => !existingKeys.has(rowDedupeKey(r)));
  if (newRows.length > 0) {
    const headerRow =
      targetFormat === "v1" ? V1_HEADER_ROW : targetFormat === "v4" ? V4_HEADER_ROW : LOG_HEADER_ROW;
    await appendSheetRows(hotel.sheetId, floorName, newRows.map(toSheetCells), headerRow);
  }

  return {
    status: "success",
    message: `Uploaded to ${floorName}.`,
    added: newRows.length,
    skipped: acceptedRows.length - newRows.length,
    skippedUnknown,
    unknownRooms: Array.from(unknownRooms).sort(),
  };
}

/** Imports one room's Upkey "Lock auditing" PDF. The floor is picked by chooseUpkeyFloor (the
 * room's registered floor, else a tab with the same floor number, else a new "Floor N"), and the
 * floor tab and room are created when missing. Rows go into the floor's own tab when it is empty
 * or already Upkey; if it holds another format they go into its "<floor> (Upkey)" companion tab. */
async function uploadUpkeyPdf(hotel: HotelRecord, buffer: Buffer): Promise<UploadState> {
  let parsed;
  try {
    parsed = await parseUpkeyPdf(buffer);
  } catch (err) {
    if (err instanceof UpkeyPdfError) return { status: "error", message: err.message };
    throw err;
  }

  // Guards against uploading one hotel's PDF into another hotel's sheet.
  if (!hotelNamesMatch(parsed.hotelName, hotel.hotelName)) {
    return {
      status: "error",
      message: `This PDF is for "${parsed.hotelName || "an unknown hotel"}", not ${hotel.hotelName}.`,
    };
  }

  const floorTabs = await listFloorNames(hotel.sheetId);
  const choice = chooseUpkeyFloor(
    parsed.room,
    floorTabs,
    await listFloorsForRoom(hotel.sheetId, parsed.room)
  );
  if ("error" in choice) return { status: "error", message: choice.error };
  const { floorName } = choice;

  const tabs = await listTabNames(hotel.sheetId);
  const mainRows = tabs.includes(floorName) ? await readSheetRows(hotel.sheetId, floorName) : [];
  let targetTab = floorName;
  let existingSheetRows = mainRows;
  if (mainRows.length > 0 && detectSheetFormat(mainRows[0]) !== "v3") {
    const hasData = filledRowNumbers(mainRows).length > 0;
    if (hasData) {
      // Never mix formats in one tab: Upkey rows go into the floor's companion tab.
      targetTab = upkeyTabFor(floorName);
      existingSheetRows = tabs.includes(targetTab) ? await readSheetRows(hotel.sheetId, targetTab) : [];
    } else {
      // A floor with only a header (e.g. created with "Add floor") can switch to Upkey safely.
      await writeHeaderRow(hotel.sheetId, floorName, V3_HEADER_ROW, mainRows[0]);
    }
  }

  const existingKeys = new Set(
    existingSheetRows.slice(1).map((cells) => rowDedupeKey(rawLogRowFromCells(cells, "v3")))
  );
  const newRows = parsed.rows.filter((r) => !existingKeys.has(rowDedupeKey(r)));

  await addRoomsToRoster(hotel.sheetId, floorName, [parsed.room]);
  if (newRows.length > 0) {
    await appendSheetRows(hotel.sheetId, targetTab, newRows.map(upkeyRowToSheetCells), V3_HEADER_ROW);
  }

  return {
    status: "success",
    message: `Uploaded Room ${parsed.room} to ${floorName}.`,
    added: newRows.length,
    skipped: parsed.rows.length - newRows.length,
    skippedUnknown: 0,
    unknownRooms: [],
  };
}

/** Rows are appended with USER_ENTERED, which would turn "2026/10/30 12:58:21" into a
 * locale-formatted date. A leading apostrophe keeps it as the original text. */
function upkeyRowToSheetCells(row: RawLogRowV3): string[] {
  const [lockDate, ...rest] = rowToCells(row);
  return [`'${lockDate}`, ...rest];
}

/** Like upkeyRowToSheetCells: keeps the v4 "10/31/2026 9:15:00 PM" times (Time, Time Issued,
 * Time Modified) as text, so Sheets doesn't reformat them (the after-hours check reads the AM/PM). */
function eventRowToSheetCells(row: RawLogRow): string[] {
  const cells = rowToCells(row);
  return cells.map((c, i) => ([1, 8, 10].includes(i) && c !== "" ? `'${c}` : c));
}

/** Sheet row numbers (1-based, header excluded) that have any non-blank cell. */
function filledRowNumbers(sheetRows: string[][]): number[] {
  return sheetRows.flatMap((cells, i) => (i > 0 && cells.some((c) => c.trim() !== "") ? [i + 1] : []));
}
