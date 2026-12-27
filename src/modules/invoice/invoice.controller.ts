import { StatusCodes } from 'http-status-codes';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import handoverService from './handover.service';
import invoiceService from './invoice.service';

const getMyInvoices = catchAsync(async (req, res) => {
  const { email } = req.user;
  const result = await invoiceService.getMyInvoices(email);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Invoices fetched successfully',
    data: result,
  });
});

const getAllInvoices = catchAsync(async (_req, res) => {
  const result = await invoiceService.getAllInvoices();

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Invoices fetched successfully',
    data: result,
  });
});

const verifyPickupToken = catchAsync(async (req, res) => {
  const result = await handoverService.lookupPickup(req.body?.tokenOrCode);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Pickup code found',
    data: result,
  });
});

const confirmPickup = catchAsync(async (req, res) => {
  const result = await handoverService.confirmPickup(req.body?.tokenOrCode, req.user!.email);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Marked as picked up',
    data: result,
  });
});

const invoiceController = {
  getMyInvoices,
  getAllInvoices,
  verifyPickupToken,
  confirmPickup,
};

export default invoiceController;
