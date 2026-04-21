const { Donor, User, Notification, Hospital } = require('../models');
const { Op } = require('sequelize');
const emailService = require('./emailService');
const messageService = require('./messageService');
const { haversineDistance } = require('../utils/haversine');

class DonorNotificationService {
  normalizeBloodType(value) {
    return typeof value === 'string' ? value.trim().toUpperCase() : '';
  }

  normalizeLocation(location) {
    if (!location) {
      return null;
    }

    const latitude = Number.parseFloat(location.latitude ?? location.lat);
    const longitude = Number.parseFloat(location.longitude ?? location.lng);

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return null;
    }

    return { latitude, longitude };
  }

  normalizeAlert(alert) {
    const bloodType = this.normalizeBloodType(alert.bloodType || alert.blood_type);
    const shortage = Math.max(0, Number(alert.shortage || 0));

    return {
      bloodType,
      shortage,
      severity: alert.severity || (shortage >= 10 ? 'high' : 'medium'),
      hospitalId: alert.hospitalId || alert.hospital_id || null,
      hospitalName: alert.hospitalName || alert.hospital_name || null,
      location: this.normalizeLocation(alert.location),
      predictedDemand: Number(alert.predictedDemand || alert.predicted_demand_7d || 0),
      currentStock: Number(alert.currentStock || alert.current_stock || 0),
      daysUntilShortage: Number(alert.daysUntilShortage || alert.days_until_shortage || 0) || null,
      riskLevel: alert.riskLevel || alert.risk_level || alert.severity || 'medium',
    };
  }

  async resolveAlertContext(alert, options = {}) {
    let hospitalContext = options.hospitalContext || null;
    let hospitalId = alert.hospitalId || hospitalContext?.id || null;
    let hospitalName = alert.hospitalName || hospitalContext?.hospital_name || hospitalContext?.hospitalName || null;
    let location = this.normalizeLocation(alert.location || hospitalContext?.location || hospitalContext);

    if ((!location || !hospitalName) && hospitalId) {
      const hospital = await Hospital.findByPk(hospitalId);
      if (hospital) {
        hospitalContext = hospital.toJSON();
        hospitalName = hospitalName || hospital.hospital_name;
        location = location || this.normalizeLocation({
          latitude: hospital.latitude,
          longitude: hospital.longitude,
        });
      }
    }

    if ((!location || !hospitalId) && hospitalName) {
      const hospital = await Hospital.findOne({ where: { hospital_name: hospitalName } });
      if (hospital) {
        hospitalContext = hospital.toJSON();
        hospitalId = hospitalId || hospital.id;
        location = location || this.normalizeLocation({
          latitude: hospital.latitude,
          longitude: hospital.longitude,
        });
      }
    }

    return {
      hospitalId,
      hospitalName,
      location,
      hospitalContext,
    };
  }

  async hasRecentNotification({
    userId,
    type,
    actionUrl,
    title,
    cooldownHours = 12,
  }) {
    const since = new Date(Date.now() - cooldownHours * 60 * 60 * 1000);
    const where = {
      user_id: userId,
      type,
      created_at: {
        [Op.gte]: since,
      },
    };

    if (actionUrl) {
      where.action_url = actionUrl;
    }

    if (title) {
      where.title = title;
    }

    const existing = await Notification.findOne({ where });
    return Boolean(existing);
  }

  buildBloodNeedMessage({ bloodType, shortage, hospitalName, daysUntilShortage }) {
    const parts = [
      hospitalName
        ? `${hospitalName} needs ${bloodType} blood.`
        : `${bloodType} blood is currently needed in Blood Suite.`,
      shortage > 0 ? `Estimated shortage: ${shortage} unit(s).` : null,
      daysUntilShortage ? `Action is recommended within ${daysUntilShortage} day(s).` : null,
      'Please review the alert in the system.',
    ].filter(Boolean);

    return parts.join(' ');
  }

  async findEligibleDonors(bloodType, limit = 10, location = null, radiusKm = 20) {
    try {
      const normalizedBloodType = this.normalizeBloodType(bloodType);
      const donors = await Donor.findAll({
        where: {
          blood_type: normalizedBloodType,
          is_eligible: true,
        },
        include: [{
          model: User,
          as: 'user',
          where: { is_active: true },
          attributes: ['id', 'email', 'is_active'],
        }],
        order: [
          ['last_donation_date', 'ASC'],
          ['created_at', 'ASC'],
        ],
      });

      const donorItems = donors
        .map((donor) => donor.toJSON())
        .filter((donor) => donor.user?.is_active !== false);

      if (!location) {
        return donorItems.slice(0, limit);
      }

      const donorsWithDistance = donorItems
        .filter((donor) => Number.isFinite(Number(donor.latitude)) && Number.isFinite(Number(donor.longitude)))
        .map((donor) => ({
          ...donor,
          distance: haversineDistance(
            location.latitude,
            location.longitude,
            Number.parseFloat(donor.latitude),
            Number.parseFloat(donor.longitude),
          ),
        }))
        .sort((left, right) => left.distance - right.distance);

      const withinRadius = donorsWithDistance.filter((donor) => donor.distance <= radiusKm);
      if (withinRadius.length > 0) {
        return withinRadius.slice(0, limit);
      }

      return donorsWithDistance.slice(0, limit);
    } catch (error) {
      console.error('Error finding eligible donors:', error);
      return [];
    }
  }

  async sendDonationRequests(bloodType, shortageAmount, location = null, options = {}) {
    try {
      const normalizedBloodType = this.normalizeBloodType(bloodType);
      const shortageUnits = Math.max(1, Number(shortageAmount || 0));
      const radiusKm = Number(options.radiusKm || 20);
      const eligibleDonors = await this.findEligibleDonors(
        normalizedBloodType,
        Math.max(5, shortageUnits * 2),
        location,
        radiusKm,
      );

      if (eligibleDonors.length === 0) {
        return {
          success: false,
          bloodType: normalizedBloodType,
          shortageAmount: shortageUnits,
          notificationsSent: 0,
          emailsSent: 0,
          smsSent: 0,
          whatsappSent: 0,
          skippedExisting: 0,
          eligibleDonorsFound: 0,
          locationUsed: Boolean(location),
          searchRadiusKm: radiusKm,
          message: 'No eligible donors found',
        };
      }

      let notificationsSent = 0;
      let emailsSent = 0;
      let smsSent = 0;
      let whatsappSent = 0;
      let skippedExisting = 0;

      for (const donor of eligibleDonors) {
        const actionUrl = `/schedule-donation?bloodType=${encodeURIComponent(normalizedBloodType)}`;
        const alreadyNotified = await this.hasRecentNotification({
          userId: donor.user.id,
          type: 'donation_request',
          actionUrl,
          cooldownHours: options.cooldownHours || 12,
        });

        if (alreadyNotified) {
          skippedExisting += 1;
          continue;
        }

        const distanceNote = donor.distance != null
          ? ` You are approximately ${donor.distance.toFixed(1)} km from the request location.`
          : '';

        await Notification.create({
          user_id: donor.user.id,
          type: 'donation_request',
          title: `Urgent request for ${normalizedBloodType} blood`,
          message: `A shortage of ${normalizedBloodType} blood has been predicted.${options.hospitalName ? ` ${options.hospitalName} needs support.` : ''}${distanceNote} Please consider donating if you are available and eligible.`,
          priority: shortageUnits >= 10 ? 'critical' : 'high',
          action_required: true,
          action_url: actionUrl,
          expiry_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });

        notificationsSent += 1;

        if (donor.user.email) {
          try {
            const emailResult = await emailService.sendDonationRequestEmail({
              to: donor.user.email,
              donorName: donor.full_name,
              bloodType: normalizedBloodType,
              shortageAmount: shortageUnits,
              hospitalName: options.hospitalName || null,
            });

            if (emailResult.success) {
              emailsSent += 1;
            }
          } catch (emailError) {
            console.error(`Failed to send donation email to ${donor.user.email}:`, emailError);
          }
        }

        if (donor.phone) {
          try {
            const messageResult = await messageService.sendDonationRequestMessages({
              phone: donor.phone,
              donorName: donor.full_name,
              bloodType: normalizedBloodType,
              shortageAmount: shortageUnits,
              hospitalName: options.hospitalName || null,
            });

            if (messageResult.sms?.success) {
              smsSent += 1;
            }

            if (messageResult.whatsapp?.success) {
              whatsappSent += 1;
            }
          } catch (messageError) {
            console.error(`Failed to send donor messages to ${donor.phone}:`, messageError);
          }
        }
      }

      return {
        success: notificationsSent > 0 || emailsSent > 0 || smsSent > 0 || whatsappSent > 0,
        bloodType: normalizedBloodType,
        shortageAmount: shortageUnits,
        notificationsSent,
        emailsSent,
        smsSent,
        whatsappSent,
        skippedExisting,
        eligibleDonorsFound: eligibleDonors.length,
        locationUsed: Boolean(location),
        searchRadiusKm: radiusKm,
      };
    } catch (error) {
      console.error('Error sending donation requests:', error);
      return {
        success: false,
        bloodType: this.normalizeBloodType(bloodType),
        shortageAmount,
        notificationsSent: 0,
        emailsSent: 0,
        smsSent: 0,
        whatsappSent: 0,
        skippedExisting: 0,
        error: error.message,
      };
    }
  }

  async broadcastBloodNeedAlert(alert, options = {}) {
    const actionUrl = `/notifications?type=blood_need_alert&bloodType=${encodeURIComponent(alert.bloodType)}`;
    const recipients = await User.findAll({
      where: {
        role: {
          [Op.in]: ['donor', 'hospital', 'blood_bank_manager'],
        },
        is_active: true,
      },
      attributes: ['id', 'role'],
    });

    let notificationsCreated = 0;
    let skippedExisting = 0;

    for (const recipient of recipients) {
      const alreadyNotified = await this.hasRecentNotification({
        userId: recipient.id,
        type: 'blood_need_alert',
        actionUrl,
        cooldownHours: options.broadcastCooldownHours || 6,
      });

      if (alreadyNotified) {
        skippedExisting += 1;
        continue;
      }

      const donorActionUrl = `/schedule-donation?bloodType=${encodeURIComponent(alert.bloodType)}`;

      await Notification.create({
        user_id: recipient.id,
        type: 'blood_need_alert',
        title: `${String(alert.severity || 'high').toUpperCase()} ${alert.bloodType} blood alert`,
        message: this.buildBloodNeedMessage(alert),
        priority: alert.severity === 'critical' ? 'critical' : alert.severity === 'high' ? 'high' : 'medium',
        action_required: recipient.role === 'donor',
        action_url: recipient.role === 'donor' ? donorActionUrl : '/analytics/forecast',
        expiry_date: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
      });

      notificationsCreated += 1;
    }

    return {
      notificationsCreated,
      skippedExisting,
      totalRecipients: recipients.length,
    };
  }

  async createDispatchSummary(actorUserId, alert, dispatchResult, broadcastResult, options = {}) {
    if (!actorUserId) {
      return null;
    }

    const actionUrl = `/notifications?type=delivery_summary&bloodType=${encodeURIComponent(alert.bloodType)}`;
    const alreadyNotified = await this.hasRecentNotification({
      userId: actorUserId,
      type: 'delivery_summary',
      actionUrl,
      cooldownHours: options.summaryCooldownHours || 1,
    });

    if (alreadyNotified) {
      return null;
    }

    const lines = [
      `Blood Suite finished sending ${alert.bloodType} shortage alerts.`,
      `Targeted donor alerts: ${dispatchResult.notificationsSent} in-app, ${dispatchResult.emailsSent} email, ${dispatchResult.smsSent} SMS, ${dispatchResult.whatsappSent} WhatsApp.`,
      `Nearby/eligible donors considered: ${dispatchResult.eligibleDonorsFound}.`,
      `General blood-need alerts sent to ${broadcastResult.notificationsCreated} non-admin users.`,
      dispatchResult.skippedExisting > 0 || broadcastResult.skippedExisting > 0
        ? `${dispatchResult.skippedExisting + broadcastResult.skippedExisting} recent alert record(s) were skipped to avoid duplicates.`
        : null,
    ].filter(Boolean);

    const notification = await Notification.create({
      user_id: actorUserId,
      type: 'delivery_summary',
      title: `Alert dispatch completed for ${alert.bloodType}`,
      message: lines.join(' '),
      priority: dispatchResult.notificationsSent > 0 || broadcastResult.notificationsCreated > 0 ? 'medium' : 'low',
      action_required: false,
      action_url: actionUrl,
      expiry_date: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
    });

    return notification;
  }

  async processShortageAlerts(alerts, options = {}) {
    const results = [];

    for (const rawAlert of alerts) {
      const alert = this.normalizeAlert(rawAlert);

      if (!alert.bloodType || alert.shortage <= 0) {
        continue;
      }

      const context = await this.resolveAlertContext(alert, options);
      const dispatchResult = await this.sendDonationRequests(
        alert.bloodType,
        alert.shortage,
        context.location,
        {
          cooldownHours: options.cooldownHours || 12,
          hospitalName: context.hospitalName || alert.hospitalName || null,
          radiusKm: options.radiusKm || 20,
        }
      );

      const broadcastResult = await this.broadcastBloodNeedAlert(
        {
          ...alert,
          hospitalName: context.hospitalName || alert.hospitalName || null,
          location: context.location,
        },
        {
          broadcastCooldownHours: options.broadcastCooldownHours || 6,
        }
      );

      const summaryNotification = await this.createDispatchSummary(
        options.actorUserId || null,
        {
          ...alert,
          hospitalName: context.hospitalName || alert.hospitalName || null,
        },
        dispatchResult,
        broadcastResult,
        options
      );

      results.push({
        ...dispatchResult,
        broadcastNotificationsCreated: broadcastResult.notificationsCreated,
        broadcastNotificationsSkipped: broadcastResult.skippedExisting,
        broadcastRecipients: broadcastResult.totalRecipients,
        summaryNotificationId: summaryNotification?.id || null,
      });
    }

    return results;
  }
}

module.exports = new DonorNotificationService();
